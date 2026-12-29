import { useEffect, useState, useCallback, useRef, useReducer, useMemo } from 'react';
import { withRemoteCounts } from './inboxView';
import type { RemoteDrain, RemoteTier } from '../../preload/remoteTypes';
import { RenameRemoteModal } from './components/RenameRemoteModal';
import { remotePane, unreachableBanner, unreachableRemoteNames } from './remoteView';
import { usePorts } from './usePorts';
import { useServingSessionNames } from './useServingSessionNames';
import { WorkspaceTabStrip } from './components/WorkspaceTabStrip';
import { ToastStack } from './components/Toast';
import { toastReducer, makeToast, type Toast, type ToastKind } from './toasts';
import { LeftRail } from './components/LeftRail';
import { ObservabilityPane } from './components/ObservabilityPane';
import { TerminalPane } from './components/TerminalPane';
import { SessionDrawer, type DrawerRequest, type DrawerView } from './components/SessionDrawer';
import { BottomBar } from './components/BottomBar';
import { WorkspaceModal, suggestCloneName } from './components/WorkspaceModal';
import type { WorkspaceFormSubmit } from './components/WorkspaceForm';
import { CloseWorkspaceModal } from './components/CloseWorkspaceModal';
import { DeleteWorkspaceModal } from './components/DeleteWorkspaceModal';
import { EditWorkspaceModal, containerLevelChanged } from './components/EditWorkspaceModal';
import { SettingsModal } from './components/SettingsModal';
import LoadoutBrowserModal from './components/LoadoutBrowserModal';
import { useDropIngestion } from './dropIngestion';
import {
  applyContainerEdit,
  type WorkspaceLifecycleApi,
  type WorkspaceManifest
} from './workspaceLifecycle';
import { contextBarSummary } from './contextBarSource';
import { clearOnVaultChange, consumeRestart, dismissEnv, recreateBanner, requestRestart, startAction, startPromptNote, credsRecreateCopy, undismissEnv } from './envStale';
import { EnvStaleStartDialog, type StartChoice } from './components/EnvStaleStartDialog';
import { GithubAccessRequestModal } from './components/GithubAccessRequestModal';
import { NetworkAccessRequestModal } from './components/NetworkAccessRequestModal';
import { busyClaudeIdSet, openSessionMap, type OpenTabRef } from './busySessions';
import { mergeWaitingSessionIds } from './waitingSessions';
import {
  resolveBusyClaudeIds,
  resolveWaitingClaudeIds,
  resolveBusyByWorkspace,
  resolveWaitingByWorkspace,
  type PeerKind
} from './sessionStatusMerge';
import { buildTabReport } from './tabReport';
import type {
  WorkspaceObservabilitySummary,
  SessionListItem,
  UsageBudget,
  UiPrefs,
  InboxCounts,
  InboxConfig,
  QuietState,
  PortOpenVia,
  StoreStatus
} from '../../preload';
import { storeBannerText } from './storeView';
import { SignedOutBanner } from './components/SignedOutBanner';
import { signInFlow } from './signInFlowInstance';
import { blockFor, signedOutBanner } from './signedOutView';
import { EMPTY_REMOTE_AUTH, type RemoteAuthState } from '../../preload/remoteAuth';
import type { CaptureSettings } from '../../preload/captureSettings';
import type { ExtraMount } from '../../preload/extraMounts';
import type { WorkspacePublish } from '../../preload/publish';
import { portPopupCopy } from './portToast';
import { InboxChip } from './components/InboxChip';
import { InboxView, type InboxSection } from './components/InboxView';
import { publishPayload } from './components/publishTargets';
import { isWarm } from './fleetTemperature';
import type { AwsStatus, GithubAccess, GithubAccessRequestView, CredentialLifetimeOverrides, GithubTokenLifetimeOverride, NetworkAccessRequestView } from '../../preload';
import { awsSignInFlow } from './awsSignInFlowInstance';
import { awsSignedOutBanner, sameRoles } from './awsWorkspaceView';
import { sameAccess } from './githubAccessView';
import { sameLifetime } from './githubTokenLifetimeView';
import { shortCredentialRows } from './credentialLifetimeView';
import { AwsSignedOutBanner } from './components/AwsSignedOutBanner';
import { windowOfTabs, type WindowsState } from '../../preload/windowTypes';
import { initialWindowsState, poppedOutCounts } from './popoutWindows';

/** Outcome of the stale-env start prompt; 'cancelled' = superseded by a newer prompt. */
type StartOutcome = 'start' | 'recreated' | 'cancelled' | 'failed';

/** The lifecycle IPC surface `applyContainerEdit` needs, bound to `window.api`.
 *  Shared by the recreate banner and the resume-time image refresh. */
function makeLifecycleApi(): WorkspaceLifecycleApi {
  return {
    getManifest: (id) =>
      window.api.workspace.getManifest(id) as Promise<WorkspaceManifest | null>,
    ensureImage: (onProgress, image) => window.api.workspace.ensureImage(onProgress, image),
    stop: (cid) => window.api.workspace.stop(cid),
    start: (id) => window.api.workspace.start(id),
    remove: (cid, opts) => window.api.workspace.remove(cid, opts),
    create: (input) => window.api.workspace.create(input)
  };
}

export type WorkspaceState = 'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable';
export type WorkspaceKind = 'container' | 'local' | 'remote';
export type AuthMode = 'oauth' | 'apikey' | 'endpoint';
export type Harness = 'claude-code' | 'pi';

export interface WorkspaceColor {
  hue: number;
}
export interface WorkspaceEnv {
  plain: Record<string, string>;
  secretKeys: string[];
}
export interface WorkspaceResources {
  cpus?: number;
  memoryMb?: number;
}
export type MirrorSetting = 'on' | 'off';
export type CleanupSetting = 'delete' | 'preserve';
export interface WorkspaceMirror {
  default: MirrorSetting;
  cleanup: CleanupSetting;
}

// Cross-workspace committee control (#118) — render-side mirror of the manifest
// blocks. `control.canControl` = outbound grants (makes this a "manager");
// `accessibility.reachable` = inbound opt-in (makes this a reachable "expert").
export type CommitteeVerb = 'read' | 'post' | 'pause';
export interface ControlGrant {
  id: string;
  verbs: CommitteeVerb[];
}
export interface ControlConfig {
  canControl?: ControlGrant[];
}
export interface AccessibilityConfig {
  reachable: boolean;
  acceptFrom?: string[];
  roleHint?: string;
}

/**
 * Render-side projection of the main-process `Workspace` type. Identity is
 * the ULID (`id`) — stable across renames, container churn, etc. The
 * `containerId` is only present for live workspaces (state !== 'deleted')
 * and is what backend operations like attach/stop/pause/remove need.
 */
export interface WorkspaceSummary {
  id: string;
  name: string;
  description?: string;
  labels: string[];
  color?: WorkspaceColor;
  containerId?: string;
  state: WorkspaceState;
  /** Present on state:'unreachable' rows — the state before the daemon died. */
  lastKnownState?: 'running' | 'paused' | 'stopped' | 'deleted';
  /** Vault env changed since the container was created / local sessions spawned. */
  envStale?: boolean;
  /** Has AWS roles, but the container was created without AWS_CONFIG_FILE. */
  awsEnvMissing?: boolean;
  /** The container's GitHub token wiring doesn't match `githubAccess`; a recreate applies it. */
  githubEnvMissing?: boolean;
  /** Container still on Docker's default bridge; a recreate moves it to its own network. */
  sharedNetwork?: boolean;
  /** Windows container whose TCP broker was created without a token; a recreate adds one. */
  brokerTokenMissing?: boolean;
  /** Container not yet behind the network gateway; a recreate moves it. */
  gatewayMissing?: boolean;
  linkMissing?: boolean;
  status?: string;
  workspaceRoot: string;
  workspaceSubdir: string;
  kind: WorkspaceKind;
  /** Local workspaces only (#253): how claude is invoked. undefined ⇒ native. */
  launcher?:
    | { mode: 'native' }
    | {
        mode: 'wsl';
        distro: string;
        shell: string;
        home: string;
        claudePath: string;
        interopEnabled?: boolean;
        ignoreClaudeVersion?: string;
      }
    | { mode: 'custom'; command: string };
  /** Per-workspace xterm renderer override (#268). undefined ⇒ inherit the
   *  app-level default. */
  terminalRenderer?: 'dom' | 'canvas' | 'webgl';
  image?: string;
  authMode: AuthMode;
  /** authMode 'endpoint' only — id into the app-level model-endpoint registry (#250). */
  endpointId?: string;
  /** Which coding agent runs here; absent = claude-code. */
  harness?: Harness;
  env: WorkspaceEnv;
  resources?: WorkspaceResources;
  /** kind 'container' only: extra host folders bound into the container. */
  mounts?: ExtraMount[];
  /** Container only: Docker API proxy access (manifest). */
  docker?: { enabled: boolean };
  /** Container only: Remote Control opt-in (manifest). */
  remoteControl?: { enabled: boolean };
  /** kind 'container' only: AWS catalog profile names; index 0 is the default. */
  awsRoles?: string[];
  /** kind 'container' only: GitHub access rules and the request policy. */
  githubAccess?: GithubAccess;
  githubTokenLifetime?: GithubTokenLifetimeOverride;
  /** Local and container only: remote workspaces this one publishes to (main sets `since`). */
  publish?: WorkspacePublish;
  mirror: WorkspaceMirror;
  /** Loadouts installed into this workspace (#16-followup); absent ⇒ none. */
  installedLoadouts?: { id: string; title: string; version?: string }[];
  /** Outbound committee grants (#118); presence of a grant ⇒ this is a manager. */
  control?: ControlConfig;
  /** Inbound committee opt-in (#118); absent ⇒ unreachable (default-deny). */
  accessibility?: AccessibilityConfig;
  /** Host-private inbox permissions (#407). */
  inbox?: InboxConfig;
  /** Knowledge capture settings (#483 §5a); absent = all defaults. */
  knowledgeCapture?: CaptureSettings;
  /** kind 'remote' only: the fleet-host bookmark (tier is display only). */
  remote?: { url: string; tier: RemoteTier | null; login: string | null; checkedAt: number };
  createdAt: number;
  lastUsedAt: number;
}

// One of 14 preset hues from the workspace color palette (OKLCH L=72%
// C=0.14, evenly spaced 360°/14 ≈ 25.7° apart). If the workspace hasn't
// picked a hue, hash the name into the same space so two workspaces with
// different names get different chip colors without explicit picking.
const PRESET_HUES = Array.from({ length: 14 }, (_, i) => Math.round((i * 360) / 14));
export function hueFor(ws: { name: string; color?: WorkspaceColor }): number {
  if (typeof ws.color?.hue === 'number') return ws.color.hue;
  let h = 0;
  for (let i = 0; i < ws.name.length; i++) h = (h * 31 + ws.name.charCodeAt(i)) >>> 0;
  return PRESET_HUES[h % PRESET_HUES.length];
}

/** CSS background-color for a hue at the workspace palette's L/C. */
export function colorFor(ws: { name: string; color?: WorkspaceColor }): string {
  return `oklch(72% 0.14 ${hueFor(ws)})`;
}

/** Read a persisted id-order array from localStorage (used for chip order). */
function loadIdOrder(key: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '');
    if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v;
  } catch {
    /* fall through */
  }
  return [];
}

/**
 * Stable-sort `list` by a saved id order. Items whose id is in `order` lead, in
 * that order; anything not yet in `order` (newly created workspaces) keeps its
 * original relative position at the end. Pure — used to apply the user's
 * drag-reordered chip order to each fresh `workspace:list`.
 */
function applyIdOrder<T extends { id: string }>(list: T[], order: string[]): T[] {
  const rank = new Map(order.map((id, i) => [id, i]));
  return list
    .map((item, i) => ({ item, i }))
    .sort((a, b) => {
      const ra = rank.get(a.item.id) ?? Infinity;
      const rb = rank.get(b.item.id) ?? Infinity;
      return ra === rb ? a.i - b.i : ra - rb;
    })
    .map(({ item }) => item);
}

/** Move `draggedId` to sit immediately before `targetId` in a list of items. */
function moveBefore<T extends { id: string }>(list: T[], draggedId: string, targetId: string): T[] {
  if (draggedId === targetId) return list;
  const dragged = list.find((x) => x.id === draggedId);
  if (!dragged) return list;
  const without = list.filter((x) => x.id !== draggedId);
  const ti = without.findIndex((x) => x.id === targetId);
  if (ti < 0) return list;
  without.splice(ti, 0, dragged);
  return without;
}

export function App() {
  const apiReady = typeof window !== 'undefined' && !!window.api;
  const [backendReady, setBackendReady] = useState<boolean | null>(null);
  const [vaultAvailable, setVaultAvailable] = useState<boolean | null>(null);
  const [mockMode, setMockMode] = useState(false);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [githubRequests, setGithubRequests] = useState<GithubAccessRequestView[]>([]);
  useEffect(() => {
    let live = true;
    window.api.github.accessRequests().then(
      (l) => live && setGithubRequests(l),
      () => undefined
    );
    const off = window.api.github.onAccessRequests(setGithubRequests);
    return () => {
      live = false;
      off();
    };
  }, []);
  const [networkRequests, setNetworkRequests] = useState<NetworkAccessRequestView[]>([]);
  useEffect(() => {
    let live = true;
    window.api.network.accessRequests().then(
      (l) => live && setNetworkRequests(l),
      () => undefined
    );
    const off = window.api.network.onAccessRequests(setNetworkRequests);
    return () => {
      live = false;
      off();
    };
  }, []);
  // Latest workspace list, readable from stable callbacks without re-binding.
  const workspacesRef = useRef<WorkspaceSummary[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Inbox (#407): when open it takes the main pane; the workspace chip
  // deselects but `selectedId` (and so the rails) keeps the last workspace.
  const [inboxOpen, setInboxOpen] = useState(false);
  const [inboxSection, setInboxSection] = useState<InboxSection>('todos');
  // The automations workspace (#407 Phase 5b): no chip of its own; the Inbox fronts it.
  const [roleWsId, setRoleWsId] = useState<string | null>(null);
  const [assignRoleOnCreate, setAssignRoleOnCreate] = useState(false);
  useEffect(() => {
    const load = () => void window.api.automations.roleWorkspace().then(setRoleWsId);
    load();
    return window.api.automations.onChanged(load);
  }, []);
  const [localCounts, setLocalCounts] = useState<InboxCounts>({ open: 0, urgent: 0, high: 0 });
  useEffect(() => {
    void window.api.inbox.counts().then(setLocalCounts);
    return window.api.inbox.onChanged(setLocalCounts);
  }, []);
  // D137: the chip adds remote counts; the tray, taskbar and dock (main) stay local-only.
  const [remoteCounts, setRemoteCounts] = useState<Required<InboxCounts>>({ open: 0, urgent: 0, high: 0, approvals: 0 });
  useEffect(() => {
    const load = () => void window.api.remoteInbox.counts().then(({ unavailable: _u, ...c }) => setRemoteCounts(c)).catch(() => undefined);
    load();
    const t = setInterval(load, 30_000);
    const off = window.api.remote.onChanged((c) => { if (c.channel === 'inbox:changed' || c.channel === 'proposals:changed') load(); });
    return () => { clearInterval(t); off(); };
  }, []);
  const inboxCounts = useMemo(() => withRemoteCounts(localCounts, remoteCounts), [localCounts, remoteCounts]);
  const [drains, setDrains] = useState<Record<string, RemoteDrain>>({});
  useEffect(() => {
    // A push that lands before the snapshot is newer than it.
    void window.api.remote.drainStates().then((s) => setDrains((p) => ({ ...s, ...p }))).catch(() => undefined);
    return window.api.remote.onDrain((u) => setDrains((p) => ({ ...p, [u.workspaceId]: u.drain })));
  }, []);
  const [remoteAuth, setRemoteAuth] = useState<RemoteAuthState>(EMPTY_REMOTE_AUTH);
  useEffect(() => {
    // Every push is the whole state and newer than the snapshot.
    let pushed = false;
    const off = window.api.remote.onAuth((s) => {
      pushed = true;
      setRemoteAuth(s);
    });
    void window.api.remote.authState().then((s) => { if (!pushed) setRemoteAuth(s); }).catch(() => undefined);
    return off;
  }, []);
  useEffect(() => {
    if (!remoteAuth.signedOut) signInFlow.reset();
  }, [remoteAuth.signedOut]);
  const [shortCreds, setShortCreds] = useState<CredentialLifetimeOverrides[]>([]);
  useEffect(() => {
    let live = true;
    window.api.credentials.lifetimeOverrides().then((l) => live && setShortCreds(l), () => undefined);
    const off = window.api.credentials.onLifetimeOverrides((l) => setShortCreds(l));
    return () => {
      live = false;
      off();
    };
  }, []);
  const [awsStatus, setAwsStatus] = useState<AwsStatus | null>(null);
  useEffect(() => {
    let live = true;
    const load = (refresh: boolean): Promise<void> =>
      window.api.aws.status({ refresh }).then((s) => { if (live) setAwsStatus(s); }, () => undefined);
    const off = window.api.aws.onChanged(() => void load(false));
    void load(false).then(() => load(true));
    return () => {
      live = false;
      off();
    };
  }, []);
  useEffect(() => {
    if (awsStatus?.signedIn) awsSignInFlow.reset();
  }, [awsStatus?.signedIn]);
  // A pushed status is newer than the fetched one. main broadcasts
  // inbox:changed when the Postgres store becomes ready.
  const [storeStatus, setStoreStatus] = useState<StoreStatus | null>(null);
  useEffect(() => {
    let live = true;
    window.api.store.getSettings()
      .then((s) => { if (live) setStoreStatus((cur) => cur ?? s.status); })
      .catch(() => undefined);
    const off = window.api.store.onStatus(setStoreStatus);
    return () => { live = false; off(); };
  }, []);
  // Notifications (#407 Phase 2): quiet state for the inbox header, and the
  // todo to focus when a toast / OS notification is opened.
  const [quiet, setQuiet] = useState<QuietState | null>(null);
  const [inboxFocus, setInboxFocus] = useState<{ todoId: string; nonce: number } | null>(null);
  useEffect(() => {
    void window.api.notifications.quietState().then(setQuiet);
    return window.api.notifications.onChanged(setQuiet);
  }, []);
  useEffect(() => {
    void window.api.notifications.setViewing({ workspaceId: selectedId, inboxOpen });
  }, [selectedId, inboxOpen]);
  // Automation names (#407 Phase 3) join workspace names so automation-sourced
  // todos and notifications read "log-watch", not "automation".
  const [automationList, setAutomationList] = useState<Array<{ id: string; name: string; enabled: boolean }>>([]);
  useEffect(() => {
    const load = () => void window.api.automations.list().then((l) => setAutomationList(l.map((a) => ({ id: a.id, name: a.name, enabled: a.enabled }))));
    load();
    return window.api.automations.onChanged(load);
  }, []);
  const workspaceNames = useMemo(
    () => ({
      ...Object.fromEntries(automationList.map((a) => [a.id, a.name])),
      ...Object.fromEntries(workspaces.map((w) => [w.id, w.name]))
    }),
    [workspaces, automationList]
  );
  const vaultWorkspaces = useMemo(
    () => workspaces.map(({ id, name, kind, envStale }) => ({ id, name, kind, envStale: !!envStale })),
    [workspaces]
  );
  const [createOpen, setCreateOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<null | 'settings' | 'endpoints' | 'notifications' | 'account'>(null);
  const [browseOpen, setBrowseOpen] = useState(false);
  // Observability rail collapse, persisted across restarts (pure UI pref —
  // localStorage, not the main-side config.json).
  const [obsCollapsed, setObsCollapsed] = useState(
    () => localStorage.getItem('obsRailCollapsed') === '1'
  );
  const toggleObsCollapsed = useCallback(() => {
    setObsCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem('obsRailCollapsed', next ? '1' : '0');
      return next;
    });
  }, []);
  // Left rail collapse, same pattern/precedent as the observability rail (#4).
  const [leftCollapsed, setLeftCollapsed] = useState(
    () => localStorage.getItem('leftRailCollapsed') === '1'
  );
  const toggleLeftCollapsed = useCallback(() => {
    setLeftCollapsed((prev) => {
      const next = !prev;
      localStorage.setItem('leftRailCollapsed', next ? '1' : '0');
      return next;
    });
  }, []);
  // User's drag-reordered chip order (workspace ids). Applied to every fresh
  // `workspace:list` so `workspaces` is always the display-ordered source (#1).
  const wsOrderRef = useRef<string[]>(loadIdOrder('workspaceOrder'));
  // A just-created workspace to focus the moment it comes up warm; suppresses
  // the auto-select "rescue" until then so creation doesn't bounce away (#2).
  const pendingSelectRef = useRef<string | null>(null);
  // The shared folder path (<fleetRoot>/shared), fetched once from app config.
  // Drives the observability rail's "Shared" link.
  const [sharedDir, setSharedDir] = useState<string | null>(null);
  // Auto-reload loadouts into running workspaces when claude is idle (#16).
  // Mirrors the config setting; default on until the first config.get resolves.
  const [autoReloadLoadouts, setAutoReloadLoadouts] = useState(true);
  // Plan-usage bar (observability rail): the configured allowance + the live
  // rolling-window spend, polled separately from per-workspace summaries.
  const [usageBudget, setUsageBudget] = useState<UsageBudget | null>(null);
  const [budgetSpentTokens, setBudgetSpentTokens] = useState(0);
  // Display prefs; null until the first config.get resolves (defaults = shown).
  const [uiPrefs, setUiPrefs] = useState<UiPrefs | null>(null);
  const [closeTargetId, setCloseTargetId] = useState<string | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [editTargetId, setEditTargetId] = useState<string | null>(null);
  const [editFocus, setEditFocus] = useState<'aws' | 'github' | 'network' | undefined>(undefined);
  const [renameRemoteId, setRenameRemoteId] = useState<string | null>(null);
  // When the user clicks Clone (Saved-row footer, chip menu, or
  // EditWorkspaceModal), the source spec lands here and the modal
  // reopens on the New tab pre-filled. Cleared when modal closes.
  const [cloneSource, setCloneSource] =
    useState<Partial<WorkspaceFormSubmit & { id: string }> | null>(null);
  // Workspaces whose container-level fields were just edited while
  // running. TerminalPane reads this map to render the
  // recreate banner; clearing happens on Restart or Dismiss.
  const [restartBannerIds, setRestartBannerIds] = useState<Set<string>>(new Set());
  const [envDismissed, setEnvDismissed] = useState<Set<string>>(new Set());
  const [restartSessionsReq, setRestartSessionsReq] = useState<Record<string, number>>({});
  const [startPrompt, setStartPrompt] = useState<{ name: string; note: string; resolve: (c: StartChoice) => void } | null>(null);
  const startPromptRef = useRef<{ resolve: (c: StartChoice) => void } | null>(null);
  // Bound each render; lets the stable handleResumeSession reach prepareStart.
  const prepareStartRef = useRef<(w: WorkspaceSummary) => Promise<StartOutcome>>(async () => 'start');
  const [summaries, setSummaries] = useState<
    Record<string, WorkspaceObservabilitySummary | null>
  >({});

  // Per-workspace active tab id, bubbled up from TerminalPane.
  // Keyed by workspace id (ULID) — names are mutable, ids aren't.
  const [activeTabByWorkspace, setActiveTabByWorkspace] = useState<
    Record<string, string>
  >({});
  // Whether each workspace's active tab is a fresh (+-created) one vs. loaded
  // from inventory — drives the terminal context-bar fallback (#148).
  const [activeTabFreshByWorkspace, setActiveTabFreshByWorkspace] = useState<
    Record<string, boolean>
  >({});

  // Per-workspace busy *broker* session ids, detected from the PTY title glyph
  // and bubbled up from each TerminalPane. Resolved below to the set of busy
  // *claude* session UUIDs so the left-rail Sessions list can pulse exactly the
  // running sessions' rows, and OR'd (via resolveBusyByWorkspace) into the
  // per-workspace chip. The old per-workspace boolean signal (onBusyChange) is
  // gone — the chip now derives from these granular ids so peer-status (#286)
  // can override a stuck glyph per session (#283).
  const [busyBrokerByWorkspace, setBusyBrokerByWorkspace] = useState<Record<string, string[]>>({});
  const handleBusyIds = useCallback((workspaceId: string, ids: string[]) => {
    setBusyBrokerByWorkspace((prev) => {
      const prevIds = prev[workspaceId] ?? [];
      // Order-insensitive equality — skip the state churn when nothing changed.
      if (prevIds.length === ids.length && prevIds.every((id) => ids.includes(id))) return prev;
      return { ...prev, [workspaceId]: ids };
    });
  }, []);
  // Per-workspace LIVE broker session ids (tabs whose PTY hasn't ended),
  // bubbled up from each TerminalPane. Resolved with the busy set below into
  // the claude-UUID-keyed open map for the Sessions list's Open group.
  const [liveBrokerByWorkspace, setLiveBrokerByWorkspace] = useState<Record<string, string[]>>({});
  const handleLiveIds = useCallback((workspaceId: string, ids: string[]) => {
    setLiveBrokerByWorkspace((prev) => {
      const prevIds = prev[workspaceId] ?? [];
      // Order-SENSITIVE: the Open group follows tab-strip order, so a tab drag
      // must propagate even when the id set is unchanged.
      if (prevIds.length === ids.length && prevIds.every((id, i) => id === ids[i])) return prev;
      return { ...prev, [workspaceId]: ids };
    });
  }, []);
  const [openSessions, setOpenSessions] = useState<Map<string, OpenTabRef>>(new Map());
  const openSessionsRef = useRef(openSessions);
  useEffect(() => { openSessionsRef.current = openSessions; }, [openSessions]);
  // Pop-out windows (D235): known before the first render, so no pane mounts a tab another window holds.
  const [windowsState, setWindowsState] = useState<WindowsState | null>(() => initialWindowsState());
  const windowsStateRef = useRef(windowsState);
  windowsStateRef.current = windowsState;
  useEffect(() => {
    if (!window.api?.windows) return;
    let live = true;
    void window.api.windows.list().then((s) => live && setWindowsState(s), () => undefined);
    const off = window.api.windows.onChanged(setWindowsState);
    return () => {
      live = false;
      off();
    };
  }, []);
  const inWindowCounts = useMemo(() => poppedOutCounts(windowsState), [windowsState]);
  const tabWindows = useMemo(() => windowOfTabs(windowsState), [windowsState]);
  /** Claude session ids whose open tab is in a pop-out window → that window. */
  const sessionWindows = useMemo(() => {
    const out = new Map<string, number>();
    for (const [claudeId, ref] of openSessions) {
      const id = tabWindows.get(ref.brokerSessionId);
      if (id !== undefined) out.set(claudeId, id);
    }
    return out;
  }, [openSessions, tabWindows]);
  const [busySessionIds, setBusySessionIds] = useState<Set<string>>(new Set());
  // Session summary drawer (#647). `drawerView` is what it shows now, which can
  // differ from the request after navigating from search into a session.
  const [drawer, setDrawer] = useState<DrawerRequest | null>(null);
  const [drawerView, setDrawerView] = useState<DrawerView | null>(null);
  const [drawerSearchTarget, setDrawerSearchTarget] = useState<{ scope: 'all' | string; label: string } | null>(null);
  const [revealSession, setRevealSession] = useState<{ id: string; nonce: number } | null>(null);
  const drawerNonce = useRef(0);
  const closeDrawer = useCallback((): void => {
    setDrawer(null);
    setDrawerView(null);
  }, []);
  const handleDrawerView = useCallback((v: DrawerView): void => {
    setDrawerView(v);
    if (v.mode === 'session') setRevealSession({ id: v.sessionId, nonce: ++drawerNonce.current });
  }, []);
  const openSummary = useCallback(
    (item: SessionListItem): void => {
      if (drawer && drawerView?.mode === 'session' && drawerView.sessionId === item.id) closeDrawer();
      else setDrawer({ kind: 'session', item, nonce: ++drawerNonce.current });
    },
    [drawer, drawerView, closeDrawer]
  );
  const openDrawerSearch = useCallback(
    (query: string): void => {
      if (!query && drawer && drawerView?.mode === 'search') closeDrawer();
      else setDrawer({ kind: 'search', query, nonce: ++drawerNonce.current });
    },
    [drawer, drawerView, closeDrawer]
  );
  // workspaceId -> set of claude session UUIDs blocked on AskUserQuestion.
  const [waitingByWorkspace, setWaitingByWorkspace] = useState<Map<string, Set<string>>>(new Map());
  // Authoritative claude-session status from peer-status files (#286): claude
  // session UUID -> busy|idle|waiting. Merged over the title glyph below.
  const [peerStatus, setPeerStatus] = useState<Map<string, PeerKind>>(new Map());
  // ws -> (broker session id -> claude session id), resolved in the busy effect
  // and lifted to state so the peer-status merge can attribute claude ids to
  // workspaces for the chip.
  const [claudeMappings, setClaudeMappings] = useState<Map<string, Map<string, string>>>(new Map());

  // Latest committee message injected into each workspace (#123). The `nonce`
  // bumps on every inbound so TerminalPane re-shows its `[committee]` toast even
  // when the same text is posted twice.
  const [inboundByWorkspace, setInboundByWorkspace] = useState<
    Record<string, { message: string; nonce: number }>
  >({});
  useEffect(() => {
    return window.api.committee.onInbound((workspaceId, message) => {
      setInboundByWorkspace((prev) => ({
        ...prev,
        [workspaceId]: { message, nonce: (prev[workspaceId]?.nonce ?? 0) + 1 }
      }));
    });
  }, []);

  const [activeTabSummary, setActiveTabSummary] = useState<
    WorkspaceObservabilitySummary | null
  >(null);

  // Pending resume request from the Sessions list, targeted at one workspace.
  // App brings the container up, selects the workspace, and hands this to the
  // matching TerminalPane, which opens a `claude --resume <uuid>` tab and
  // clears it via onResumeConsumed. `token` lets the same session be resumed
  // again later (a fresh token re-fires the pane's effect).
  const [resumeRequest, setResumeRequest] = useState<{
    workspaceId: string;
    claudeSessionId: string;
    title: string;
    token: number;
  } | null>(null);
  const resumeTokenRef = useRef(0);
  const [browserRequest, setBrowserRequest] = useState<{ workspaceId: string; url: string; newTab: boolean; token: number } | null>(null);
  const browserTokenRef = useRef(0);
  const [activateRequest, setActivateRequest] = useState<{
    workspaceId: string;
    brokerSessionId: string;
    token: number;
  } | null>(null);
  const activateTokenRef = useRef(0);

  // Toasts — one unified component (src/renderer/src/toasts.ts + components/
  // Toast.tsx) drives both the global bottom-center stack here and the in-tab
  // committee toast in TerminalPane. Most are transient (auto-dismiss after
  // ttl); the MCP-unreachable toast is sticky (see the mcp:status effect
  // below). Used by the loadout reload (#16), drag-and-drop results (#87), and
  // MCP health (#159 follow-up). `kind`: 'progress' (spinner, default), 'ok'/
  // 'error' (status glyph + coloring), 'info' (eyebrow-only, e.g. committee).
  const [toasts, dispatchToast] = useReducer(toastReducer, [] as Toast[]);
  const toastIdRef = useRef(0);
  const dismissToast = useCallback((id: number): void => dispatchToast({ type: 'dismiss', id }), []);
  const pushToast = useCallback(
    (message: string, eyebrow?: string, ttlMs = 4000, kind: ToastKind = 'progress', key?: string): void => {
      const id = ++toastIdRef.current;
      dispatchToast({
        type: 'push',
        toast: makeToast(id, {
          kind,
          message,
          eyebrow,
          placement: 'global',
          sticky: false,
          dismissible: false,
          key
        })
      });
      setTimeout(() => dispatchToast({ type: 'dismiss', id }), ttlMs);
    },
    []
  );

  // Notifications (#407 Phase 2): in-app toast when the window is focused, and
  // click-through from either a toast or an OS notification.
  const openNotificationTarget = useCallback((t: { todoId: string | null; workspaceId: string | null }) => {
    if (t.todoId) {
      setInboxOpen(true);
      setInboxSection('todos');
      setInboxFocus({ todoId: t.todoId, nonce: Date.now() });
    } else if (t.workspaceId) {
      setInboxOpen(false);
      setSelectedId(t.workspaceId);
    } else {
      setInboxOpen(true);
    }
  }, []);
  useEffect(() => window.api.notifications.onOpen(openNotificationTarget), [openNotificationTarget]);
  useEffect(() => window.api.presence.onOpenInbox(() => setInboxOpen(true)), []);
  useEffect(
    () =>
      window.api.notifications.onToast((n) => {
        const id = ++toastIdRef.current;
        const urgent = n.priority === 'urgent';
        dispatchToast({
          type: 'push',
          toast: makeToast(id, {
            kind: 'info',
            message: n.title,
            eyebrow: n.kind === 'input-wait' ? 'needs input' : n.kind === 'digest' ? 'notifications resumed' : n.priority,
            placement: 'global',
            sticky: urgent,
            dismissible: true,
            key: n.dedupeKey ?? undefined,
            action: { label: 'Open', onClick: () => { dispatchToast({ type: 'dismiss', id }); openNotificationTarget(n); } }
          })
        });
        if (!urgent) setTimeout(() => dispatchToast({ type: 'dismiss', id }), 6000);
      }),
    [openNotificationTarget]
  );

  const showTabSummary = async (workspaceId: string, brokerSessionId: string): Promise<void> => {
    const claudeId = [...openSessionsRef.current].find(
      ([, r]) => r.workspaceId === workspaceId && r.brokerSessionId === brokerSessionId
    )?.[0];
    if (!claudeId) return;
    const item = (await window.api.sessions.list(workspaceId)).find((r) => r.id === claudeId);
    if (item) openSummary(item);
    else pushToast('No transcript for this tab yet.', 'Summary', 4000, 'info');
  };

  const handleResumeSession = useCallback(
    async (item: SessionListItem): Promise<void> => {
      try {
        // Already open as a live tab somewhere? Jump to it instead of
        // spawning a duplicate `claude --resume` tab.
        const openTab = openSessionsRef.current.get(item.id);
        const popped = openTab ? windowOfTabs(windowsStateRef.current).get(openTab.brokerSessionId) : undefined;
        if (popped !== undefined) {
          await window.api.windows.focus(popped);
          return;
        }
        if (openTab) {
          setSelectedId(openTab.workspaceId);
          setActivateRequest({ ...openTab, token: ++activateTokenRef.current });
          return;
        }
        // Guard: if the target workspace is unreachable (daemon down), calling
        // sessions.resume would hit ECONNREFUSED. Surface a toast and bail.
        const ws = workspacesRef.current.find((w) => w.id === item.workspaceId);
        if (ws?.state === 'unreachable') {
          pushToast(
            'Docker daemon unreachable — resume this session when it\'s back.',
            'Resume blocked',
            6000,
            'error'
          );
          return;
        }
        if (ws) {
          const r = await prepareStartRef.current(ws);
          if (r === 'cancelled' || r === 'failed') return;
        }
        const res = await window.api.sessions.resume(item.workspaceId);
        if (!res) {
          // Container gone / not recreatable here — non-fatal.
          // eslint-disable-next-line no-console
          console.warn('resume: workspace container could not be brought up', item.workspaceId);
          return;
        }
        setSelectedId(item.workspaceId);
        setResumeRequest({
          workspaceId: item.workspaceId,
          claudeSessionId: item.id,
          title: item.userSetName || item.aiTitle || item.firstUserMessage || 'resumed',
          token: ++resumeTokenRef.current
        });
        refresh();
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn('resume failed:', err);
      }
    },
    [pushToast]
  );

  // Loadout reload request, targeted at one workspace (#16). Set when a loadout
  // is installed and the auto-reload setting is on; handed to the matching
  // TerminalPane, which reloads its active session in place once idle.
  const [reloadRequest, setReloadRequest] = useState<{
    workspaceId: string;
    token: number;
  } | null>(null);
  const reloadRequestTokenRef = useRef(0);
  // MCP health → a single sticky "unreachable" toast (#159 follow-up). Main
  // broadcasts mcp:status on listener bind success/failure (change-only). While
  // down we show one keyed sticky error toast (Open log + ✕); the ✕ snoozes it
  // for the duration of this outage, and a reconnect clears it. A window opened
  // mid-outage learns the current status via getMcpStatus().
  useEffect(() => {
    const apply = (s: { ok: boolean; detail?: string }): void => {
      if (s.ok) {
        dispatchToast({ type: 'dismissKey', key: 'mcp-down' });
        return;
      }
      dispatchToast({
        type: 'push',
        toast: makeToast(++toastIdRef.current, {
          kind: 'error',
          eyebrow: 'MCP unreachable',
          message: "claude-fleet-state can't reach the host (:7071).",
          placement: 'global',
          sticky: true,
          dismissible: true,
          key: 'mcp-down',
          action: { label: 'Open log', onClick: () => void window.api.app.openErrorLog() }
        })
      });
    };
    void window.api.app.getMcpStatus().then(apply).catch(() => {});
    return window.api.app.onMcpStatus(apply);
  }, []);
  // Started via "Continue without settings": config.json is unreadable, so
  // settings run on defaults and every save is refused until it's fixed.
  useEffect(() => {
    void window.api.config
      .unreadablePath()
      .then((path) => {
        if (!path) return;
        dispatchToast({
          type: 'push',
          toast: makeToast(++toastIdRef.current, {
            kind: 'error',
            eyebrow: "Settings can't be saved",
            message: `${path} is not valid JSON. Running on default settings; fix the file and restart.`,
            placement: 'global',
            sticky: true,
            dismissible: false,
            key: 'config-unreadable'
          })
        });
      })
      .catch(() => {});
  }, []);
  // Open the loopback preview for a serving port — shared by the detection
  // toast and the rail's Serving section. Errors surface as toasts.
  const openPreview = useCallback((workspaceId: string, port: number, via: PortOpenVia = 'rail') => {
    const name = workspacesRef.current.find((w) => w.id === workspaceId)?.name ?? 'workspace';
    void window.api.ports
      .open(workspaceId, port, via)
      .then(({ hostPort, tabUrl }) => {
        if (tabUrl) {
          setSelectedId(workspaceId);
          setBrowserRequest({ workspaceId, url: tabUrl, newTab: false, token: ++browserTokenRef.current });
          return;
        }
        if (hostPort === null) {
          pushToast(
            `Nothing is answering on port ${port} in ${name} anymore — the server may have stopped.`,
            'Preview',
            6000,
            'error'
          );
        }
      })
      .catch(() => {
        pushToast(`Couldn't open the preview for port ${port} in ${name}.`, 'Preview', 6000, 'error');
      });
  }, []);

  // A page's window.open / target=_blank opens a new browser tab in the same workspace (D229).
  useEffect(() => {
    const offOpen = window.api.browser.onOpenRequest(({ workspaceId, url }) => {
      setBrowserRequest({ workspaceId, url, newTab: true, token: ++browserTokenRef.current });
    });
    const offNotice = window.api.browser.onNotice(({ message }) => pushToast(message, 'Browser', 6000, 'info'));
    return () => {
      offOpen();
      offNotice();
    };
  }, []);

  const killServingPort = useCallback((workspaceId: string, port: number) => {
    const name = workspacesRef.current.find((w) => w.id === workspaceId)?.name ?? 'workspace';
    void window.api.ports.kill(workspaceId, port).then(({ ok, error }) => {
      if (!ok) {
        pushToast(
          `Couldn't kill the server on port ${port} in ${name}${error ? ` — ${error}` : ''}.`,
          'Serving',
          6000,
          'error'
        );
      }
    });
  }, []);

  const servingPorts = usePorts();
  const servingSessionNames = useServingSessionNames(servingPorts);

  // Serving-row session chip → jump to the owning tab (same activateRequest
  // path the Sessions-list jump uses).
  const focusServingSession = useCallback((workspaceId: string, brokerSessionId: string) => {
    setSelectedId(workspaceId);
    setActivateRequest({ workspaceId, brokerSessionId, token: ++activateTokenRef.current });
  }, []);

  // Preview popup: a declared port began serving (or the undeclared fallback
  // fired). Sticky — the toast or the rail are the only ways to reach the
  // preview (bridge IPs aren't routable from the host on Windows). Keyed per
  // workspace+port so a re-fire replaces rather than stacks.
  useEffect(() => {
    return window.api.ports.onDetected((p) => {
      const name = workspacesRef.current.find((w) => w.id === p.workspaceId)?.name ?? 'workspace';
      const { eyebrow, message } = portPopupCopy(p, name);
      const id = ++toastIdRef.current;
      dispatchToast({
        type: 'push',
        toast: makeToast(id, {
          kind: 'info',
          eyebrow,
          key: `port:${p.workspaceId}:${p.port}`,
          message,
          placement: 'global',
          sticky: true,
          dismissible: true,
          onClose: () => void window.api.ports.dismiss(p.workspaceId, p.port),
          action: {
            label: 'Open preview',
            onClick: () => {
              dispatchToast({ type: 'dismiss', id });
              openPreview(p.workspaceId, p.port, p.declared ? 'popup' : 'fallback');
            }
          }
        })
      });
    });
  }, [openPreview]);

  // Newer-claude cue (#336): a wsl-launcher workspace started and its distro
  // has a claude newer than the manifest-pinned one. Sticky + keyed per
  // workspace (a re-start replaces the toast instead of stacking). "Use newer"
  // repins the manifest — new sessions only; "Keep" suppresses re-offers up
  // to that version. Plain ✕ just snoozes until the next start.
  useEffect(() => {
    return window.api.claudeUpdate.onAvailable(({ workspaceId, distro, pinned, best }) => {
      const name = workspacesRef.current.find((w) => w.id === workspaceId)?.name ?? 'workspace';
      const pinnedLabel = pinned.version
        ? `pinned to ${pinned.version}`
        : 'pinned to a binary that no longer runs';
      const id = ++toastIdRef.current;
      dispatchToast({
        type: 'push',
        toast: makeToast(id, {
          kind: 'info',
          eyebrow: 'Claude update',
          key: `claude-update:${workspaceId}`,
          message: `Claude Code ${best.version} found in ${distro} — ${name} is ${pinnedLabel}. Applies to new sessions.`,
          placement: 'global',
          sticky: true,
          dismissible: true,
          action: {
            label: 'Use newer',
            onClick: () => {
              dispatchToast({ type: 'dismiss', id });
              void window.api.claudeUpdate
                .decide(workspaceId, { action: 'adopt', path: best.path })
                .catch(() => {
                  pushToast(`Couldn't update ${name}'s claude path.`, 'Claude update', 6000, 'error');
                });
            }
          },
          secondaryAction: {
            label: 'Keep',
            onClick: () => {
              dispatchToast({ type: 'dismiss', id });
              void window.api.claudeUpdate
                .decide(workspaceId, { action: 'ignore', version: best.version })
                .catch(() => {});
            }
          }
        })
      });
    });
    // dispatchToast/pushToast are stable (useReducer/useCallback []).
  }, []);

  // Drag-and-drop / clipboard-image ingestion → selected workspace's _dropped/.
  // Results surface through the existing toast stack; errors linger longer.
  const notify = useCallback(
    (kind: 'ok' | 'error', message: string): void => {
      pushToast(message, kind === 'error' ? 'Drop failed' : 'Saved', kind === 'error' ? 6000 : 4000, kind);
    },
    [pushToast]
  );
  const { dragging } = useDropIngestion({ workspaceId: selectedId, notify });
  const handleReloadStarted = useCallback(
    (workspaceId: string): void => {
      const name = workspacesRef.current.find((w) => w.id === workspaceId)?.name ?? 'workspace';
      pushToast(`Applying loadout in ${name}…`, 'Reloading');
    },
    [pushToast]
  );
  const handleRefreshRequested = useCallback(
    (name: string, busyNow: boolean): void => {
      pushToast(
        busyNow ? `Refreshing ${name} when idle…` : `Refreshing ${name}…`,
        'Refreshing'
      );
    },
    [pushToast]
  );
  // A refresh that can't identify its tab's conversation is skipped, never
  // guessed — resuming the wrong session silently cross-wires the tab (#195).
  const handleRefreshUnresolved = useCallback(
    (name: string): void => {
      pushToast(
        `Couldn't identify which conversation "${name}" holds — refresh skipped instead of switching sessions.`,
        'Refresh skipped',
        8000,
        'error'
      );
    },
    [pushToast]
  );
  // Fired by the Library after a loadout install. Auto-reload only makes sense
  // for a running container workspace whose claude is live; if the setting is
  // off the user reloads manually (the loadout loads on their next claude start).
  const handleLoadoutInstalled = useCallback(
    (workspaceId: string): void => {
      if (!autoReloadLoadouts) return;
      const ws = workspacesRef.current.find((w) => w.id === workspaceId);
      if (!ws || ws.state !== 'running' || !ws.containerId) return;
      setReloadRequest({ workspaceId, token: ++reloadRequestTokenRef.current });
    },
    [autoReloadLoadouts]
  );

  // Per-terminal context for the selected workspace — one entry per session
  // tab (from sessions.json), each with its session's context-window usage.
  // Drives the observability pane's "Context · N terminals" bars.
  const [terminals, setTerminals] = useState<
    Array<{ id: string; name: string; contextTokens: number; windowTokens: number }>
  >([]);

  const refresh = async () => {
    if (!window.api) return;
    const ok = await window.api.workspace.backendReady();
    setBackendReady(ok);
    const list = applyIdOrder((await window.api.workspace.list()) as WorkspaceSummary[], wsOrderRef.current);
    setWorkspaces(list);
    workspacesRef.current = list;
  };

  // Drag-reorder of workspace chips. `workspaces` is the display-ordered source,
  // so move the dragged workspace before the drop target and persist the new id
  // order (applied to every subsequent refresh). (#1)
  const handleReorderWorkspaces = useCallback((draggedId: string, targetId: string): void => {
    setWorkspaces((prev) => {
      const next = moveBefore(prev, draggedId, targetId);
      if (next === prev) return prev;
      wsOrderRef.current = next.map((w) => w.id);
      localStorage.setItem('workspaceOrder', JSON.stringify(wsOrderRef.current));
      workspacesRef.current = next;
      return next;
    });
  }, []);

  // Select a just-created/resumed workspace and keep focus on it as it boots:
  // pendingSelectRef suppresses the auto-select rescue until it's warm, with a
  // 10s safety release so a failed bring-up can't strand selection (#2).
  const focusWorkspaceWhenWarm = useCallback((id: string): void => {
    pendingSelectRef.current = id;
    setSelectedId(id);
    window.setTimeout(() => {
      if (pendingSelectRef.current === id) pendingSelectRef.current = null;
    }, 10000);
  }, []);

  useEffect(() => {
    if (!apiReady) return;
    refresh();
    window.api.vault.available().then(setVaultAvailable);
    window.api.app.mockMode().then(setMockMode);
    window.api.config.get().then((cfg) => {
      setSharedDir(cfg.sharedDir);
      setAutoReloadLoadouts(cfg.autoReloadLoadouts);
      setUsageBudget(cfg.usageBudget);
      setUiPrefs(cfg.uiPrefs);
    });
    const t = setInterval(refresh, 5000);
    const offVault = window.api.vault.onChanged(() => {
      setEnvDismissed(clearOnVaultChange);
      refresh();
    });
    const offAws = window.api.aws.onChanged((c) => {
      if (c.cause === 'roles') refresh();
    });
    const offGithub = window.api.github.onChanged((c) => {
      if (c.cause !== 'access') return;
      setEnvDismissed((prev) => undismissEnv(prev, c.workspaceId));
      refresh();
    });
    return () => {
      clearInterval(t);
      offVault();
      offAws();
      offGithub();
    };
  }, [apiReady]);

  // Poll fleet-wide rolling-window token spend for the plan-usage bar. Separate
  // (slower) cadence from the per-workspace summary refresh — it's a single
  // cheap aggregate and the rolling window moves on the order of minutes.
  // Null uiPrefs (not loaded yet) must not poll: the bar may be off.
  useEffect(() => {
    if (!apiReady || !uiPrefs?.showBudgetBar) return;
    const poll = () =>
      window.api.usage.rollingSpend().then((r) => setBudgetSpentTokens(r.spentTokens));
    poll();
    const t = setInterval(poll, 15000);
    return () => clearInterval(t);
  }, [apiReady, uiPrefs?.showBudgetBar]);

  // Keep a sensible selection on the "warm" fleet (running + paused — the only
  // states the top strip shows, #21). Three jobs:
  //   - On startup (nothing selected) focus the leftmost warm workspace (#3).
  //   - When a just-created workspace is coming up, lock onto it the moment it's
  //     warm and don't rescue away in the meantime — prevents the create bounce
  //     (selectedId set before `workspace:list` has caught up). (#2)
  //   - If the selected workspace leaves the warm set (stopped/removed), fall
  //     back to the leftmost warm one (or nothing).
  useEffect(() => {
    const pending = pendingSelectRef.current;
    if (pending) {
      const pw = workspaces.find((w) => w.id === pending);
      if (isWarm(pw)) {
        pendingSelectRef.current = null;
        setSelectedId(pending);
        return;
      }
      // Still booting (present-but-not-warm) or not in the list yet — hold.
      return;
    }
    const sel = selectedId ? workspaces.find((w) => w.id === selectedId) : undefined;
    if (isWarm(sel)) return;
    const firstWarm = workspaces.find(isWarm);
    setSelectedId(firstWarm?.id ?? null);
  }, [workspaces, selectedId]);

  // Observability summary distribution. Updates arrive via live push +
  // 30s safety poll. Re-keyed on the sorted workspace-id list so an
  // add/remove triggers resubscribe but a per-workspace lastUsedAt nudge
  // doesn't.
  const liveIds = workspaces
    .filter((w) => w.state !== 'deleted')
    .map((w) => w.id)
    .sort()
    .join(',');
  useEffect(() => {
    if (!apiReady) return;
    if (!liveIds) {
      setSummaries({});
      return;
    }
    const ids = liveIds.split(',');
    let cancelled = false;
    const refreshAll = async (): Promise<void> => {
      const entries = await Promise.all(
        ids.map(async (id) => {
          try {
            const s = await window.api.observability.summaryForWorkspace(id);
            return [id, s] as const;
          } catch {
            return [id, null] as const;
          }
        })
      );
      if (cancelled) return;
      setSummaries(Object.fromEntries(entries));
    };

    void refreshAll();

    const unsubscribe = window.api.observability.onSummary((workspaceId, summary) => {
      if (cancelled) return;
      if (!ids.includes(workspaceId)) return;
      setSummaries((prev) => ({ ...prev, [workspaceId]: summary }));
    });

    const id = setInterval(refreshAll, 30_000);
    return () => {
      cancelled = true;
      unsubscribe();
      clearInterval(id);
    };
  }, [apiReady, liveIds]);

  const selectedWorkspace = workspaces.find((w) => w.id === selectedId) ?? null;
  const selectedWorkspaceId = selectedWorkspace?.id ?? null;
  const activeTabId = selectedWorkspaceId
    ? activeTabByWorkspace[selectedWorkspaceId] ?? null
    : null;
  // Claude session UUID of the tab the user is looking at — highlighted in
  // the Sessions list so "where am I" is answerable at a glance.
  let currentSessionId: string | null = null;
  for (const [claudeId, ref] of openSessions) {
    if (ref.workspaceId === selectedWorkspaceId && ref.brokerSessionId === activeTabId) {
      currentSessionId = claudeId;
      break;
    }
  }
  useEffect(() => {
    if (!apiReady || !selectedWorkspaceId || !activeTabId) {
      setActiveTabSummary(null);
      return;
    }
    let cancelled = false;
    const fetchOne = async (): Promise<void> => {
      try {
        const s = await window.api.observability.summaryForBrokerSession(
          selectedWorkspaceId,
          activeTabId
        );
        if (!cancelled) setActiveTabSummary(s);
      } catch {
        if (!cancelled) setActiveTabSummary(null);
      }
    };
    void fetchOne();
    const unsubscribe = window.api.observability.onSummary((pushedWorkspaceId) => {
      if (pushedWorkspaceId === selectedWorkspaceId) void fetchOne();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [apiReady, selectedWorkspaceId, activeTabId]);

  // Per-terminal context for the selected workspace: read its session
  // inventory (sessions.json) and fetch each session's summary for the
  // context-window usage. Re-keyed on activeTabId so adding/closing a tab
  // (which moves activeId) re-reads; also refreshed on every push for the
  // selected workspace so a turn's growth shows live.
  useEffect(() => {
    if (!apiReady || !selectedWorkspaceId) {
      setTerminals([]);
      return;
    }
    let cancelled = false;
    const fetchTerminals = async (): Promise<void> => {
      try {
        const inv = await window.api.sessions.read(selectedWorkspaceId);
        const rows = await Promise.all(
          inv.sessions.map(async (s) => {
            const sum = await window.api.observability
              .summaryForBrokerSession(selectedWorkspaceId, s.id)
              .catch(() => null);
            return {
              id: s.id,
              name: s.name,
              contextTokens: sum?.lastTurnContextTokens ?? 0,
              windowTokens: sum?.contextWindowTokens ?? 200_000
            };
          })
        );
        if (!cancelled) setTerminals(rows);
      } catch {
        if (!cancelled) setTerminals([]);
      }
    };
    void fetchTerminals();
    const unsubscribe = window.api.observability.onSummary((pushedWorkspaceId) => {
      if (pushedWorkspaceId === selectedWorkspaceId) void fetchTerminals();
    });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [apiReady, selectedWorkspaceId, activeTabId]);

  // Resolve busy + live *broker* session ids → busy *claude* session UUIDs for
  // the left-rail Sessions list and → the claude-UUID-keyed open map for the
  // Sessions list's Open group. `summaryForBrokerSession` carries the mapped
  // claude session id (`sessionId`). Re-runs when either set changes and on
  // every observability push — the broker→claude mapping is learned as
  // transcripts ingest, so a freshly-busy session may not resolve on the first
  // try. Keyed on a stable, order-insensitive serialization of both sets.
  const brokerResolveKey = JSON.stringify(
    [busyBrokerByWorkspace, liveBrokerByWorkspace].map((rec) =>
      Object.entries(rec)
        .filter(([, ids]) => ids.length > 0)
        .map(([ws, ids]) => [ws, [...ids].sort()] as const)
        .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    )
  );
  useEffect(() => {
    if (!apiReady) {
      setBusySessionIds(new Set());
      setOpenSessions(new Map());
      return;
    }
    let cancelled = false;
    const resolve = async (): Promise<void> => {
      // One mapping fetch pass over the union of busy + live broker ids.
      const wanted = new Map<string, Set<string>>();
      for (const rec of [busyBrokerByWorkspace, liveBrokerByWorkspace]) {
        for (const [wsId, ids] of Object.entries(rec)) {
          if (ids.length === 0) continue;
          const set = wanted.get(wsId) ?? new Set<string>();
          for (const id of ids) set.add(id);
          wanted.set(wsId, set);
        }
      }
      const mappings = new Map<string, Map<string, string>>();
      await Promise.all(
        [...wanted.entries()].map(async ([wsId, ids]) => {
          const m = new Map<string, string>();
          await Promise.all(
            [...ids].map(async (brokerId) => {
              try {
                const sum = await window.api.observability.summaryForBrokerSession(wsId, brokerId);
                if (sum?.sessionId) m.set(brokerId, sum.sessionId);
              } catch {
                /* mapping not learned yet — resolves on a later pass */
              }
            })
          );
          mappings.set(wsId, m);
        })
      );
      if (cancelled) return;
      setClaudeMappings(mappings);
      const nextBusy = busyClaudeIdSet(busyBrokerByWorkspace, mappings);
      setBusySessionIds((prev) =>
        prev.size === nextBusy.size && [...prev].every((id) => nextBusy.has(id)) ? prev : nextBusy
      );
      const nextOpen = openSessionMap(liveBrokerByWorkspace, mappings);
      setOpenSessions((prev) => {
        if (prev.size === nextOpen.size) {
          let same = true;
          for (const [k, v] of nextOpen) {
            const p = prev.get(k);
            if (!p || p.workspaceId !== v.workspaceId || p.brokerSessionId !== v.brokerSessionId) {
              same = false;
              break;
            }
          }
          if (same) return prev;
        }
        return nextOpen;
      });
    };
    void resolve();
    const unsubscribe = window.api.observability.onSummary(() => void resolve());
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [apiReady, brokerResolveKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Subscribe to input-wait pushes (sessions blocked on AskUserQuestion).
  useEffect(() => {
    const unsubscribe = window.api.observability.onInputWait((workspaceId, waitingSessionIds) => {
      setWaitingByWorkspace((prev) => {
        const next = new Map(prev);
        if (waitingSessionIds.length === 0) next.delete(workspaceId);
        else next.set(workspaceId, new Set(waitingSessionIds));
        return next;
      });
    });
    return unsubscribe;
  }, []);

  // Subscribe to authoritative peer-status pushes (#286). Each push is the full
  // current snapshot, so replace the map wholesale.
  useEffect(() => {
    return window.api.observability.onSessionStatus((statuses) => {
      setPeerStatus(() => {
        const next = new Map<string, PeerKind>();
        for (const s of statuses) next.set(s.claudeSessionId, s.status);
        return next;
      });
    });
  }, []);

  if (!apiReady) {
    return (
      <div className="app">
        <div className="empty">
          <div className="preload-error">
            <h2>Preload script not loaded</h2>
            <p>
              <code>window.api</code> is undefined — the preload script failed to load. Stop and
              restart <code>npm run dev</code>; if you still see this after a clean restart, check
              the terminal where dev is running for a preload error.
            </p>
          </div>
        </div>
      </div>
    );
  }

  const selected = selectedWorkspace;
  const liveCount = workspaces.filter((w) => w.state !== 'deleted').length;

  /** Main resolves env from the vault at create/start, so this must run before either. */
  const applyVaultEdits = async (id: string, submit: WorkspaceFormSubmit): Promise<void> => {
    if (workspaces.find((w) => w.id === id)?.kind === 'remote') return;
    if (submit.copyVaultFrom && submit.copyVaultFrom !== id) await window.api.vault.copyWorkspace(submit.copyVaultFrom, id);
    if (submit.vaultEdits.length) await window.api.vault.applyWorkspaceEdits(id, submit.vaultEdits);
  };

  /** workspace:writeManifest ignores awsRoles; aws:setWorkspaceRoles owns them. */
  const applyAwsRoles = async (id: string, submit: WorkspaceFormSubmit, before: string[] | undefined): Promise<void> => {
    if (submit.kind !== 'container' || submit.awsRoles === undefined || sameRoles(before, submit.awsRoles)) return;
    await window.api.aws.setWorkspaceRoles(id, submit.awsRoles);
  };

  /** workspace:writeManifest ignores githubAccess; github:setWorkspaceAccess owns it. */
  const applyGithubAccess = async (id: string, submit: WorkspaceFormSubmit, before: WorkspaceSummary['githubAccess']): Promise<void> => {
    if (submit.kind !== 'container' || submit.githubAccess === undefined || sameAccess(before, submit.githubAccess)) return;
    await window.api.github.setWorkspaceAccess(id, submit.githubAccess, submit.githubAccessOpened);
  };

  /** workspace:writeManifest ignores githubTokenLifetime; github:setWorkspaceTokenLifetime owns it. */
  const applyGithubTokenLifetime = async (id: string, submit: WorkspaceFormSubmit, before: GithubTokenLifetimeOverride | undefined): Promise<void> => {
    if (submit.kind !== 'container' || submit.githubTokenLifetime === undefined || sameLifetime(before, submit.githubTokenLifetime)) return;
    await window.api.github.setWorkspaceTokenLifetime(id, submit.githubTokenLifetime);
  };

  /** Applies the form's vault edits against the minted id, then calls `workspace:create`. */
  const handleCreate = async (
    submit: WorkspaceFormSubmit,
    setStatus: (msg: string | null) => void
  ): Promise<void> => {
    const id = submit.id ?? `ws-${Date.now()}`; // WorkspaceModal mints a real ULID before calling
    const kind = submit.kind;

    if (kind === 'container') {
      // Pull the selected image (not just the default runner) so a brand-new
      // ref is fetched here with progress, rather than 404'ing at create.
      await window.api.workspace.ensureImage(({ message }) => setStatus(message), submit.image);
    }

    setStatus('Creating workspace…');
    try {
      await applyVaultEdits(id, submit);
      await window.api.workspace.create({
        id,
        name: submit.name,
        description: submit.description,
        labels: submit.labels,
        color: submit.color,
        workspaceSubdir: submit.workspaceSubdir,
        kind,
        workspaceRoot: submit.workspaceRoot,
        launcher: submit.launcher,
        image: submit.image,
        authMode: submit.authMode,
        endpointId: submit.endpointId,
        harness: submit.harness,
        env: { plain: {}, secretKeys: [] },
        resources: submit.resources,
        mounts: submit.mounts,
        docker: submit.docker,
        remoteControl: submit.remoteControl,
        // At create, so the container gets its GitHub wiring without a recreate.
        githubAccess: kind === 'container' ? submit.githubAccess ?? undefined : undefined,
        network: kind === 'container' ? submit.network : undefined,
        mirror: submit.mirror
      });
    } catch (err) {
      // No manifest ⇒ no workspace owns the lines just applied.
      const manifest = await window.api.workspace.getManifest(id).catch(() => undefined);
      if (manifest === null) await window.api.vault.deleteAllForWorkspace(id).catch(() => undefined);
      throw err;
    }
    try {
      await applyAwsRoles(id, submit, undefined);
    } catch (err) {
      pushToast(`${submit.name} was created, but its AWS roles weren't saved: ${String(err)}`, 'AWS roles', 8000, 'error');
    }
    try {
      await applyGithubTokenLifetime(id, submit, undefined);
    } catch (err) {
      pushToast(`${submit.name} was created, but its GitHub token lifetime wasn't saved: ${String(err)}`, 'GitHub', 8000, 'error');
    }
    focusWorkspaceWhenWarm(id);
    if (assignRoleOnCreate && kind === 'container') {
      setAssignRoleOnCreate(false);
      await window.api.automations.setRole(id).catch(() => undefined);
    }
    refresh();
  };

  /**
   * Resume a saved workspace, applying any edits the user made in the
   * Saved-tab expand-edit form. Three cases by the workspace's current
   * state:
   *   - **stopped / paused**: write the updated manifest, then
   *     `workspace:start(id)` resumes the existing container by id-label
   *     lookup. Container-level edits (env, image, resources, authMode, mounts)
   *     don't take effect until the container is recreated — Phase 2's
   *     recreate banner surfaces this.
   *   - **deleted** (manifest exists, no container): the create flow runs
   *     with the original id reused so state-dir + vault + observability
   *     history stay attached.
   *   - **container disappeared between list + click**: `workspace:start`
   *     returns null and we fall through to recreate.
   */
  const handleResume = async (
    submit: WorkspaceFormSubmit,
    setStatus: (msg: string | null) => void
  ): Promise<void> => {
    const id = submit.id;
    if (!id) throw new Error('handleResume requires submit.id');

    await applyVaultEdits(id, submit);

    // Always write the manifest first so renderer-visible edits
    // (description, labels, color) take effect immediately even if the
    // container needs a restart for env/image changes.
    setStatus('Saving changes…');
    await window.api.workspace.writeManifest({
      id,
      name: submit.name,
      description: submit.description,
      labels: submit.labels,
      color: submit.color,
      workspaceSubdir: submit.workspaceSubdir,
      kind: submit.kind,
      workspaceRoot: submit.workspaceRoot,
      launcher: submit.launcher,
      image: submit.image,
      authMode: submit.authMode,
      endpointId: submit.endpointId,
      harness: submit.harness,
      env: { plain: {}, secretKeys: [] },
      resources: submit.resources,
      mounts: submit.mounts,
      docker: submit.docker,
      remoteControl: submit.remoteControl,
      mirror: submit.mirror,
      accessibility: submit.accessibility,
      createdAt: Date.now(),
      lastUsedAt: Date.now()
    });
    await applyAwsRoles(id, submit, workspaces.find((w) => w.id === id)?.awsRoles);
    await applyGithubAccess(id, submit, workspaces.find((w) => w.id === id)?.githubAccess);
    await applyGithubTokenLifetime(id, submit, workspaces.find((w) => w.id === id)?.githubTokenLifetime);

    // Resume-time image refresh: if a newer image landed for this stopped
    // container, recreate it so the resume runs the new image (rather than
    // silently reusing the old one, which stop/start can't change). The main
    // verdict pulls the image and only returns true for a stopped container —
    // running/paused ones refresh via the explicit recreate banner.
    if (submit.kind === 'container') {
      // Re-listed: the vault edits above may have changed envStale.
      const fresh = ((await window.api.workspace.list()) as WorkspaceSummary[]).find((w) => w.id === id);
      if (fresh) {
        const r = await prepareStart(fresh);
        if (r === 'failed') throw new Error(`Recreating ${submit.name} failed.`);
        if (r === 'cancelled') {
          setStatus(null);
          return;
        }
        if (r === 'recreated') {
          refresh();
          return;
        }
      }
      const current = fresh;
      setStatus(`Checking ${submit.name} image…`);
      const stale = await window.api.workspace.resumeImageStale(id, ({ message }) =>
        setStatus(message)
      );
      if (stale && current?.containerId) {
        setStatus('Newer image available — recreating…');
        await applyContainerEdit(makeLifecycleApi(), { id, containerId: current.containerId }, (m) =>
          setStatus(m)
        );
        pushToast('Workspace recreated with the latest image.', 'Updated', 4000, 'ok');
        focusWorkspaceWhenWarm(id);
        refresh();
        return;
      }
    }

    setStatus(`Starting ${submit.name}…`);
    const started = (await window.api.workspace.start(id)) as WorkspaceSummary | null;
    if (started) {
      focusWorkspaceWhenWarm(id);
      refresh();
      return;
    }
    // No container exists — recreate from spec, reusing the id.
    if (submit.kind === 'container') {
      await window.api.workspace.ensureImage(({ message }) => setStatus(message), submit.image);
    }
    setStatus('Recreating workspace…');
    await window.api.workspace.create({
      id,
      name: submit.name,
      description: submit.description,
      labels: submit.labels,
      color: submit.color,
      workspaceSubdir: submit.workspaceSubdir,
      kind: submit.kind,
      workspaceRoot: submit.workspaceRoot,
      launcher: submit.launcher,
      image: submit.image,
      authMode: submit.authMode,
      endpointId: submit.endpointId,
      harness: submit.harness,
      env: { plain: {}, secretKeys: [] },
      resources: submit.resources,
      mounts: submit.mounts,
      docker: submit.docker,
      remoteControl: submit.remoteControl,
      mirror: submit.mirror
    });
    focusWorkspaceWhenWarm(id);
    refresh();
  };

  /**
   * Apply edits to a live workspace's manifest. Returns true when any
   * container-level field changed (caller flips the recreate banner
   * banner in TerminalPane).
   */
  const handleEditSave = async (submit: WorkspaceFormSubmit): Promise<boolean> => {
    const id = submit.id;
    if (!id) throw new Error('handleEditSave requires submit.id');
    const before = workspaces.find((w) => w.id === id);
    if (!before) throw new Error(`Workspace ${id} not found`);

    await applyVaultEdits(id, submit);
    await window.api.workspace.writeManifest({
      id,
      name: submit.name,
      description: submit.description,
      labels: submit.labels,
      color: submit.color,
      workspaceSubdir: submit.workspaceSubdir,
      kind: submit.kind,
      workspaceRoot: submit.workspaceRoot,
      launcher: submit.launcher,
      image: submit.image,
      authMode: submit.authMode,
      endpointId: submit.endpointId,
      harness: submit.harness,
      env: { plain: {}, secretKeys: [] },
      resources: submit.resources,
      mounts: submit.mounts,
      docker: submit.docker,
      remoteControl: submit.remoteControl,
      mirror: submit.mirror,
      accessibility: submit.accessibility,
      inbox: submit.inbox,
      knowledgeCapture: submit.knowledgeCapture,
      ...publishPayload(submit.publishTo),
      createdAt: before.createdAt,
      lastUsedAt: Date.now()
    });
    await applyAwsRoles(id, submit, before.awsRoles);
    await applyGithubAccess(id, submit, before.githubAccess);
    await applyGithubTokenLifetime(id, submit, before.githubTokenLifetime);

    const containerEdit = containerLevelChanged(before, submit);
    if (containerEdit && (before.state === 'running' || before.state === 'paused')) {
      setRestartBannerIds((prev) => {
        if (prev.has(id)) return prev;
        const next = new Set(prev);
        next.add(id);
        return next;
      });
    }
    refresh();
    return containerEdit;
  };

  /**
   * Open the modal in Clone mode pre-filled with the source's spec.
   * Strips the source's id, suggests `<source>-N` for the name, and
   * clears the color so a fresh hue is picked.
   */
  const openCloneFrom = (source: WorkspaceFormSubmit | WorkspaceSummary): void => {
    const isSummary = 'state' in source;
    const sourceKind = (id: string) => workspaces.find((w) => w.id === id)?.kind;
    const vaultSource = isSummary ? source.id : source.id ?? source.copyVaultFrom;
    const baseName = source.name;
    const clone: Partial<WorkspaceFormSubmit & { id: string }> = {
      // No id — WorkspaceModal.handleCreate mints a fresh ULID on submit.
      name: suggestCloneName(baseName, workspaces),
      description: source.description,
      labels: source.labels,
      color: undefined, // fresh hue
      workspaceSubdir: source.workspaceSubdir,
      kind: source.kind === 'remote' ? 'container' : source.kind,
      workspaceRoot: source.workspaceRoot,
      launcher: source.launcher,
      image: source.image,
      authMode: source.authMode,
      endpointId: source.endpointId,
      harness: source.harness,
      // A form submit's unsaved edits ride on top of its saved source's lines.
      copyVaultFrom: vaultSource && sourceKind(vaultSource) !== 'remote' ? vaultSource : undefined,
      vaultEdits: isSummary ? [] : source.vaultEdits,
      resources: source.resources,
      mounts: source.mounts,
      awsRoles: source.kind === 'container' ? source.awsRoles : undefined,
      githubAccess: source.kind === 'container' ? source.githubAccess ?? null : undefined,
      githubTokenLifetime: source.kind === 'container' ? source.githubTokenLifetime ?? null : undefined,
      mirror: source.mirror
    };
    setCloneSource(clone);
    setEditTargetId(null); // close edit modal if open
    setCreateOpen(true);
  };

  const restartFromBanner = async (workspaceId: string, containerId: string): Promise<boolean> => {
    // Container-level edits (image/env/resources/authMode/mounts) are fixed at
    // create time, so applying them means RECREATING the container from the
    // saved manifest — not a stop→start, which would reuse the old spec.
    // One keyed toast per recreate: image-pull progress fires many times a
    // second per layer, so unkeyed pushes stacked dozens of identical
    // toasts. The keyed toast updates in place and the result replaces it.
    const toastKey = `recreate:${workspaceId}`;
    try {
      await applyContainerEdit(
        makeLifecycleApi(),
        { id: workspaceId, containerId },
        (message) => pushToast(message, 'Recreating', 4000, 'progress', toastKey)
      );
      setRestartBannerIds((prev) => {
        if (!prev.has(workspaceId)) return prev;
        const next = new Set(prev);
        next.delete(workspaceId);
        return next;
      });
      focusWorkspaceWhenWarm(workspaceId);
      pushToast('Workspace recreated with the updated settings.', 'Recreated', 4000, 'ok', toastKey);
      return true;
    } catch (err) {
      // Keep the banner up so the user can retry.
      console.error('recreate from restart-banner failed:', err);
      pushToast(`Recreate failed: ${(err as Error).message}`, 'Recreate failed', 8000, 'error', toastKey);
      return false;
    } finally {
      refresh();
    }
  };

  const dismissBanner = (workspaceId: string): void => {
    setRestartBannerIds((prev) => {
      if (!prev.has(workspaceId)) return prev;
      const next = new Set(prev);
      next.delete(workspaceId);
      return next;
    });
  };

  const askStart = (name: string, note: string): Promise<StartChoice> => {
    startPromptRef.current?.resolve(null);
    return new Promise((resolve) => {
      startPromptRef.current = { resolve };
      setStartPrompt({ name, note, resolve });
    });
  };

  const restartSessions = (workspaceId: string): void => {
    setRestartSessionsReq((prev) => requestRestart(prev, workspaceId));
  };

  /** Recreate a container workspace (or respawn a live local one's sessions). */
  const applyEnv = async (workspaceId: string): Promise<void> => {
    const w = workspacesRef.current.find((x) => x.id === workspaceId);
    if (!w) return;
    if (w.kind === 'local') restartSessions(w.id);
    else if (w.kind === 'container' && w.containerId) await restartFromBanner(w.id, w.containerId);
  };

  /** Every renderer start path runs this first: a stale stopped container asks. */
  const prepareStart = async (w: WorkspaceSummary): Promise<StartOutcome> => {
    if (startAction(w) !== 'prompt' || !w.containerId) return 'start';
    const choice = await askStart(w.name, startPromptNote(w));
    if (choice === 'as-is') return 'start';
    if (choice === 'recreate') return (await restartFromBanner(w.id, w.containerId)) ? 'recreated' : 'failed';
    return 'cancelled';
  };
  prepareStartRef.current = prepareStart;

  const startWorkspace = async (w: WorkspaceSummary): Promise<void> => {
    if ((await prepareStart(w)) === 'start') await window.api.workspace.start(w.id);
  };

  // Union of waiting claude UUIDs across all workspaces — for the Sessions list.
  // Peer-status (#286) is authoritative: it extends waiting to all prompt kinds
  // and backends (the hook set was container/AskUserQuestion-only) and clears a
  // stale hook entry a session's peer-status says is no longer waiting.
  const waitingSessionIds = useMemo(
    () => resolveWaitingClaudeIds(mergeWaitingSessionIds(waitingByWorkspace), peerStatus),
    [waitingByWorkspace, peerStatus]
  );
  // Per-workspace boolean — for the workspace chip.
  const waitingByWorkspaceFlag = useMemo(
    () => resolveWaitingByWorkspace(waitingByWorkspace, claudeMappings, peerStatus),
    [waitingByWorkspace, claudeMappings, peerStatus]
  );
  // Busy, with peer-status as the authoritative override of the title glyph
  // (self-heals the stale-busy gap, #283): the glyph governs only sessions the
  // peer hasn't reported yet.
  const effectiveBusySessionIds = useMemo(
    () => resolveBusyClaudeIds(busySessionIds, peerStatus),
    [busySessionIds, peerStatus]
  );
  const effectiveBusyByWorkspace = useMemo(
    () => resolveBusyByWorkspace(busyBrokerByWorkspace, claudeMappings, peerStatus),
    [busyBrokerByWorkspace, claudeMappings, peerStatus]
  );
  // Feed list_tabs (fleet-state MCP) the same open-tab view the side rail draws.
  const tabReportKey = useRef('');
  useEffect(() => {
    if (!apiReady) return;
    const report = buildTabReport({
      liveBrokerByWorkspace,
      claudeMappings,
      busyClaudeIds: effectiveBusySessionIds,
      waitingClaudeIds: waitingSessionIds,
      busyBrokerByWorkspace,
      activeTabByWorkspace,
      selectedWorkspaceId
    });
    const key = JSON.stringify(report);
    if (key === tabReportKey.current) return;
    tabReportKey.current = key;
    window.api.tabs.report(report);
  }, [apiReady, liveBrokerByWorkspace, claudeMappings, effectiveBusySessionIds, waitingSessionIds, busyBrokerByWorkspace, activeTabByWorkspace, selectedWorkspaceId]);

  const remoteBanner = unreachableBanner(unreachableRemoteNames(workspaces));
  const storeBanner = storeBannerText(storeStatus);
  const signedOutText = signedOutBanner(remoteAuth, workspaces.filter((w) => w.kind === 'remote').length);
  const awsSignedOutText = awsSignedOutBanner(awsStatus, workspaces);
  const shortCredRows = shortCredentialRows(shortCreds, workspaces, Date.now());
  const hasBanners = backendReady === false || !!remoteBanner || !!storeBanner || !!signedOutText || !!awsSignedOutText || shortCredRows.length > 0;
  const selectedRemotePane = selected ? remotePane(selected) : null;

  return (
    <div
      className={`app${dragging ? ' dragging' : ''}${
        backendReady === false ? ' daemon-down' : ''
      }${remoteBanner ? ' remote-down' : ''}${hasBanners ? ' has-banners' : ''}`}
    >
      <WorkspaceTabStrip
        drains={drains}
        remoteAuth={remoteAuth}
        workspaces={roleWsId ? workspaces.filter((w) => w.id !== roleWsId) : workspaces}
        summaries={summaries}
        busyByWorkspace={effectiveBusyByWorkspace}
        inWindowCounts={inWindowCounts}
        selectedId={inboxOpen ? null : selectedId}
        backendReady={backendReady}
        mockMode={mockMode}
        onSelect={(id) => {
          setInboxOpen(false);
          setSelectedId(id);
        }}
        inboxChip={<InboxChip counts={inboxCounts} active={inboxOpen} onOpen={() => { setInboxOpen(true); if (roleWsId) setSelectedId(roleWsId); }} />}
        onNewWorkspace={() => setCreateOpen(true)}
        onOpenSettings={() => setSettingsTab('settings')}
        onCloseWorkspace={(w) => setCloseTargetId(w.id)}
        onEditWorkspace={(w) => {
          setEditFocus(undefined);
          setEditTargetId(w.id);
        }}
        onCloneWorkspace={(w) => openCloneFrom(w)}
        onDeleteWorkspace={(w) => setDeleteTargetId(w.id)}
        onRefresh={refresh}
        onStart={startWorkspace}
        onRecreate={async (w) => {
          if (w.containerId) await restartFromBanner(w.id, w.containerId);
        }}
        onReorderWorkspace={handleReorderWorkspaces}
        onRenameRemote={(w) => setRenameRemoteId(w.id)}
        waitingByWorkspace={waitingByWorkspaceFlag}
      />

      {hasBanners && (
        <div className="app-banners">
          {backendReady === false && (
            <div className="daemon-banner" role="status">
              <span className="dot" aria-hidden="true" />
              Docker daemon unreachable — container workspaces are shown from last-known state and
              can&apos;t be started or attached until it&apos;s back.
            </div>
          )}
          {remoteBanner && (
            <div className="daemon-banner remote-banner" role="status">
              <span className="dot" aria-hidden="true" />
              {remoteBanner}
            </div>
          )}
          {storeBanner && (
            <div className="daemon-banner store-banner" role="status">
              <span className="dot" aria-hidden="true" />
              {storeBanner}
            </div>
          )}
          {signedOutText && <SignedOutBanner text={signedOutText} />}
          {awsSignedOutText && <AwsSignedOutBanner text={awsSignedOutText} />}
          {shortCredRows.map((r) => (
            <div key={r.workspaceId} className="daemon-banner short-creds-banner" role="status">
              <span className="dot" aria-hidden="true" />
              {r.text}
              <button type="button" className="btn" onClick={() => void window.api.credentials.clearLifetimeOverride(r.workspaceId)}>
                Clear
              </button>
            </div>
          ))}
        </div>
      )}

      <div
        className={`app-body${leftCollapsed ? ' left-collapsed' : ''}${
          obsCollapsed ? ' obs-collapsed' : ''
        }`}
      >
        <LeftRail
          workspaces={workspaces}
          selectedWorkspaceId={selectedId}
          selectedWorkspace={selectedWorkspace}
          busySessionIds={effectiveBusySessionIds}
          waitingSessionIds={waitingSessionIds}
          openSessions={openSessions}
          sessionWindows={sessionWindows}
          currentSessionId={currentSessionId}
          collapsed={leftCollapsed}
          onToggleCollapse={toggleLeftCollapsed}
          onResume={handleResumeSession}
          onChanged={refresh}
          onLoadoutInstalled={handleLoadoutInstalled}
          onBrowse={() => setBrowseOpen(true)}
          showSessionCost={uiPrefs?.showSessionCost !== false}
          maxSessions={uiPrefs?.maxSessions ?? 0}
          maxSessionAgeDays={uiPrefs?.maxSessionAgeDays ?? 0}
          sessionsDrawer={{
            onOpenSummary: openSummary,
            onOpenSearch: openDrawerSearch,
            drawerSessionId: drawer && drawerView?.mode === 'session' ? drawerView.sessionId : null,
            drawerSearchOpen: !!drawer && drawerView?.mode === 'search',
            revealSession,
            onSearchTargetChange: setDrawerSearchTarget
          }}
        />

        <main
          className="main-pane"
          // `--hue` is a full color (same as the chips, via colorFor) — every
          // CSS consumer (context-accent band, active session-tab underline)
          // uses it directly as a color. A bare `${hueFor}deg` angle is an
          // invalid color there, which silently blanked the context bar.
          style={selected ? { ['--hue' as never]: colorFor(selected) } : undefined}
        >
          {drawer && (
            <SessionDrawer
              request={drawer}
              searchTarget={drawerSearchTarget}
              isOpenTab={(id) => openSessions.has(id)}
              onResume={(item) => void handleResumeSession(item)}
              onClose={closeDrawer}
              onViewChange={handleDrawerView}
              colorOf={(item) =>
                colorFor({ name: item.workspaceName, color: item.workspaceColorHue != null ? { hue: item.workspaceColorHue } : undefined })
              }
            />
          )}
          <div className={`main-body${inboxOpen && inboxSection === 'sessions' ? ' inbox-sessions' : ''}`}>
            {inboxOpen ? (
              <InboxView
                names={workspaceNames}
                openCount={inboxCounts.open}
                quiet={quiet}
                automationCount={automationList.filter((a) => a.enabled).length}
                approvals={inboxCounts.approvals ?? 0}
                section={inboxSection}
                onSection={setInboxSection}
                automationsWs={(() => {
                  const w = roleWsId ? workspaces.find((x) => x.id === roleWsId) : undefined;
                  return w ? { id: w.id, name: w.name, running: w.state === 'running' || w.state === 'paused' } : null;
                })()}
                workspaces={workspaces.filter((w) => w.state !== 'deleted').map((w) => ({ id: w.id, name: w.name, kind: w.kind, remoteTier: w.remote?.tier ?? null }))}
                onCreateAutomationsWs={() => {
                  setCloneSource({ name: 'automations', kind: 'container', image: 'ghcr.io/imioimi/claude-fleet/runner-devops:latest' });
                  setAssignRoleOnCreate(true);
                  setCreateOpen(true);
                }}
                onEditAutomationsWs={() => { if (roleWsId) setEditTargetId(roleWsId); }}
                onStartAutomationsWs={() => {
                  const w = roleWsId ? workspaces.find((x) => x.id === roleWsId) : undefined;
                  if (w) void startWorkspace(w).then(() => refresh());
                }}
                focusTodoId={inboxFocus?.todoId ?? null}
                focusNonce={inboxFocus?.nonce}
                onOpenSchedules={() => setSettingsTab('notifications')}
                onJump={(id) => {
                  setInboxOpen(false);
                  setSelectedId(id);
                }}
              />
            ) : liveCount === 0 ? (
              <FirstRun onNewWorkspace={() => setCreateOpen(true)} />
            ) : selectedRemotePane ? (
              <div className="empty">
                {selectedRemotePane.tone === 'error' && <div className="icon-card error">!</div>}
                <h2>{selectedRemotePane.title}</h2>
                <p>{selectedRemotePane.body}</p>
              </div>
            ) : selected?.state === 'unreachable' ? (
              <div className="empty">
                <div className="icon-card error">!</div>
                <h2>Docker daemon unreachable</h2>
                <p>
                  {selected.name} will reattach automatically when Docker is back.
                </p>
              </div>
            ) : !selected || !selected.containerId ? (
              <div className="empty">
                <p style={{ color: 'var(--ink-2)' }}>No workspace selected.</p>
              </div>
            ) : null}
            {workspaces
              // Only the warm fleet (running + paused) gets an always-mounted
              // pane — stopped/deleted live in the modal, never the main pane (#21).
              .filter((w) => (w.state === 'running' || w.state === 'paused') && w.containerId)
              .map((w) => (
                <TerminalPane
                  key={w.id}
                  tabHasSession={(bid) => [...openSessions.values()].some((r) => r.workspaceId === w.id && r.brokerSessionId === bid)}
                  onShowSummary={(bid) => void showTabSummary(w.id, bid)}
                  remoteTier={w.kind === 'remote' ? w.remote?.tier ?? null : undefined}
                  drain={w.kind === 'remote' ? drains[w.id] ?? null : null}
                  remoteBlock={w.kind === 'remote' ? blockFor(remoteAuth, w.id) : null}
                  authEpoch={remoteAuth.epoch}
                  ssoUrl={w.kind === 'remote' ? remoteAuth.conns[w.id]?.ssoUrl ?? null : null}
                  remoteName={w.name}
                  visible={(!inboxOpen && selectedId === w.id) || (inboxOpen && inboxSection === 'sessions' && w.id === roleWsId)}
                  workspaceId={w.id}
                  endpointId={w.authMode === 'endpoint' ? w.endpointId : undefined}
                  onEndpointError={(m) => pushToast(m, 'Model server', 10_000, 'error')}
                  canShell={w.kind === 'container'}
                  onShellError={(m) => pushToast(m, 'Shell', 10_000, 'error')}
                  canBrowse={w.kind === 'container'}
                  browserRequest={browserRequest?.workspaceId === w.id ? browserRequest : null}
                  onBrowserRequestConsumed={() => setBrowserRequest(null)}
                  onBrowserError={(m) => pushToast(m, 'Browser', 10_000, 'error')}
                  behindGateway={w.kind === 'container' && w.gatewayMissing !== true}
                  onManageNetwork={() => {
                    setEditFocus('network');
                    setEditTargetId(w.id);
                  }}
                  servingPorts={servingPorts[w.id]}
                  workspaceName={w.name}
                  mirrorDefault={w.mirror.default}
                  cleanupDefault={w.mirror.cleanup}
                  containerId={w.containerId!}
                  paused={w.state === 'paused'}
                  summary={contextBarSummary(
                    selectedId === w.id,
                    activeTabSummary,
                    summaries[w.id] ?? null,
                    activeTabFreshByWorkspace[w.id] ?? false
                  )}
                  inbound={inboundByWorkspace[w.id] ?? null}
                  restartBanner={recreateBanner(w, restartBannerIds, envDismissed)}
                  credsCopy={credsRecreateCopy(w)}
                  onRestartFromBanner={() => restartFromBanner(w.id, w.containerId!)}
                  onDismissBanner={() => {
                    if (restartBannerIds.has(w.id)) dismissBanner(w.id);
                    else setEnvDismissed((prev) => dismissEnv(prev, w.id));
                  }}
                  restartSessionsToken={restartSessionsReq[w.id] ?? null}
                  onRestartSessionsConsumed={() => setRestartSessionsReq((prev) => consumeRestart(prev, w.id))}
                  onResume={async () => {
                    await startWorkspace(w);
                    refresh();
                  }}
                  onActiveTabChange={(workspaceId, brokerSessionId, isFresh) => {
                    setActiveTabByWorkspace((prev) =>
                      prev[workspaceId] === brokerSessionId
                        ? prev
                        : { ...prev, [workspaceId]: brokerSessionId }
                    );
                    setActiveTabFreshByWorkspace((prev) =>
                      prev[workspaceId] === isFresh
                        ? prev
                        : { ...prev, [workspaceId]: isFresh }
                    );
                  }}
                  onBusyIdsChange={handleBusyIds}
                  onLiveIdsChange={handleLiveIds}
                  activateRequest={
                    activateRequest?.workspaceId === w.id ? activateRequest : null
                  }
                  onActivateConsumed={() => setActivateRequest(null)}
                  resumeRequest={resumeRequest?.workspaceId === w.id ? resumeRequest : null}
                  onResumeConsumed={() => setResumeRequest(null)}
                  reloadRequest={reloadRequest?.workspaceId === w.id ? reloadRequest : null}
                  onReloadConsumed={() => setReloadRequest(null)}
                  onReloadStarted={() => handleReloadStarted(w.id)}
                  onRefreshRequested={handleRefreshRequested}
                  onRefreshUnresolved={handleRefreshUnresolved}
                  waitingSessionIds={waitingSessionIds}
                  busySessionIds={effectiveBusySessionIds}
                  windows={windowsState}
                  onWindowError={(m) => pushToast(m, 'Window', 10_000, 'error')}
                />
              ))}
          </div>
        </main>

        <ObservabilityPane
          workspaceName={selected?.name ?? null}
          summary={activeTabSummary}
          workspace={selected ?? null}
          sharedDir={sharedDir}
          workspaces={workspaces}
          summaries={summaries}
          terminals={terminals}
          activeTerminalId={activeTabId}
          budget={uiPrefs?.showBudgetBar === false ? null : usageBudget}
          budgetSpentTokens={budgetSpentTokens}
          collapsed={obsCollapsed}
          onToggleCollapse={toggleObsCollapsed}
          servingPorts={servingPorts}
          onOpenPort={openPreview}
          onKillPort={killServingPort}
          sessionNames={servingSessionNames}
          onFocusSession={focusServingSession}
          awsStatus={awsStatus}
          onManageAws={(id) => {
            setEditFocus('aws');
            setEditTargetId(id);
          }}
          onAwsToast={(m, kind) => pushToast(m, 'AWS', kind === 'error' ? 6000 : 4000, kind)}
          onAwsChanged={refresh}
          onManageGithub={(id) => {
            setEditFocus('github');
            setEditTargetId(id);
          }}
          onOpenAccountSettings={() => setSettingsTab('account')}
        />
      </div>

      <BottomBar vaultAvailable={vaultAvailable} />

      <WorkspaceModal
        open={createOpen}
        workspaces={workspaces}
        vaultAvailable={vaultAvailable}
        dockerUp={backendReady !== false}
        onClose={() => {
          setCreateOpen(false);
          setCloneSource(null);
          setAssignRoleOnCreate(false);
        }}
        onCreate={async (submit, setStatus) => {
          await handleCreate(submit, setStatus);
          setCloneSource(null);
        }}
        onResume={handleResume}
        onClone={async (submit) => openCloneFrom(submit)}
        onDelete={(w) => setDeleteTargetId(w.id)}
        initialNewTabValues={cloneSource}
        onOpenSettings={(tab) => setSettingsTab(tab)}
        onRemoteAdded={(id) => {
          setCreateOpen(false);
          focusWorkspaceWhenWarm(id);
          refresh();
        }}
      />
      {(() => {
        const target = renameRemoteId ? workspaces.find((w) => w.id === renameRemoteId && w.kind === 'remote') : undefined;
        if (!target) return null;
        return (
          <RenameRemoteModal
            id={target.id}
            name={target.name}
            onClose={() => {
              setRenameRemoteId(null);
              refresh();
            }}
          />
        );
      })()}
      {(() => {
        if (!editTargetId) return null;
        const target = workspaces.find((w) => w.id === editTargetId);
        if (!target) return null;
        return (
          <EditWorkspaceModal
            workspace={target}
            workspaces={workspaces}
            vaultAvailable={vaultAvailable}
            onClose={() => {
              setEditTargetId(null);
              setEditFocus(undefined);
            }}
            focusSection={editFocus}
            onSave={handleEditSave}
            onClone={async (submit) => openCloneFrom(submit)}
            onDeleted={() => {
              if (selectedId === target.id) setSelectedId(null);
              refresh();
            }}
            onOpenSettings={(tab) => setSettingsTab(tab)}
          />
        );
      })()}
      {(() => {
        if (!deleteTargetId) return null;
        const target = workspaces.find((w) => w.id === deleteTargetId);
        if (!target) return null;
        return (
          <DeleteWorkspaceModal
            workspace={target}
            onClose={() => setDeleteTargetId(null)}
            onDeleted={() => {
              if (selectedId === target.id) setSelectedId(null);
              refresh();
            }}
          />
        );
      })()}
      {(() => {
        if (!closeTargetId) return null;
        const target = workspaces.find((w) => w.id === closeTargetId);
        if (!target || !target.containerId) return null;
        return (
          <CloseWorkspaceModal
            workspace={target}
            onClose={() => setCloseTargetId(null)}
            onClosed={() => {
              if (selectedId === target.id) setSelectedId(null);
              refresh();
            }}
          />
        );
      })()}
      {browseOpen && (
        <LoadoutBrowserModal
          workspace={selectedWorkspace}
          onClose={() => setBrowseOpen(false)}
          onChanged={() => void refresh()}
        />
      )}
      {settingsTab && (
        <SettingsModal
          initialTab={settingsTab}
          names={workspaceNames}
          workspaces={vaultWorkspaces}
          onApplyEnv={applyEnv}
          onClose={() => setSettingsTab(null)}
          onSaved={(cfg) => {
            setSharedDir(cfg.sharedDir);
            // Pick up any usage-budget / display-prefs change made in the modal.
            window.api.config.get().then((c) => {
              setUsageBudget(c.usageBudget);
              setUiPrefs(c.uiPrefs);
            });
            refresh();
          }}
        />
      )}
      {startPrompt && (
        <EnvStaleStartDialog
          name={startPrompt.name}
          note={startPrompt.note}
          onChoose={(c) => {
            startPrompt.resolve(c);
            startPromptRef.current = null;
            setStartPrompt(null);
          }}
        />
      )}
      {githubRequests.length > 0 && <GithubAccessRequestModal request={githubRequests[0]} more={githubRequests.length - 1} />}
      {githubRequests.length === 0 && networkRequests.length > 0 && <NetworkAccessRequestModal request={networkRequests[0]} more={networkRequests.length - 1} />}
      {dragging && (
        <div className="drop-overlay" aria-hidden="true">
          <div className="drop-overlay-card">
            <div className="drop-overlay-title">Drop to add to this workspace</div>
            <div className="drop-overlay-sub">
              {selected ? `→ ${selected.name} · _dropped/` : 'Select a workspace first'}
            </div>
          </div>
        </div>
      )}
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

// The empty/first-run view doubles as the product's pitch: a new user opens
// claude-fleet to nothing, so the main pane sells what the fleet does before
// asking them to create a workspace. Each card names a distinctive capability
// and the value it buys; the footer strip name-drops the secondary features.
const FLEET_FEATURES: { glyph: string; title: string; body: string }[] = [
  {
    glyph: '⠿',
    title: 'Run a whole fleet at once',
    body: 'Drive 3–6 Claude Code sessions side by side in one window — one keyboard, one set of credentials. Stop juggling terminals and start delegating in parallel.'
  },
  {
    glyph: '▣',
    title: 'Every agent fully sandboxed',
    body: 'Each workspace runs claude in its own Docker container against a private folder. Agents work at full tilt without stepping on each other — or on your machine.'
  },
  {
    glyph: '❚❚',
    title: 'Experts that never lose the thread',
    body: 'Pause an agent mid-thought and wake it later with its in-memory context intact. Build specialists that learn your codebase once and stay ready to act.'
  },
  {
    glyph: '◑',
    title: 'See every token and tool call',
    body: 'Live cost, token burn, context window, and tool activity for each session — read straight from Claude’s transcripts, never scraped from the screen.'
  },
  {
    glyph: '⌘',
    title: 'Orchestrate with the Committee',
    body: 'Let a manager agent coordinate a panel of expert workspaces — real multi-agent collaboration, with you watching the whole conversation.'
  },
  {
    glyph: '⇲',
    title: 'Drop in anything',
    body: 'Drag files, images, web content, or text onto the window and it lands in the agent’s folder with the path on your clipboard. The window is the inbox.'
  }
];

function FirstRun({ onNewWorkspace }: { onNewWorkspace: () => void }) {
  return (
    <div className="landing">
      <section className="landing-hero">
        <span className="eyebrow">
          <span className="dot" />
          claude fleet
        </span>
        <h1>Command a fleet of Claude agents.</h1>
        <p className="landing-lede">
          One window to launch, watch, and steer a small fleet of isolated Claude Code
          workspaces — each in its own sandbox, each with live cost and context telemetry,
          all under your hand.
        </p>
        <div className="landing-cta">
          <button className="btn primary" onClick={onNewWorkspace}>
            + Launch your first workspace
          </button>
          <span className="hint">Takes a workspace folder and an API key — about a minute.</span>
        </div>
      </section>

      <section className="landing-features">
        {FLEET_FEATURES.map((f) => (
          <article className="feature-card" key={f.title}>
            <div className="feature-glyph" aria-hidden="true">
              {f.glyph}
            </div>
            <h3>{f.title}</h3>
            <p>{f.body}</p>
          </article>
        ))}
      </section>

      <footer className="landing-more">
        <span className="eyebrow">also inside</span>
        <ul>
          <li>
            <strong>Loadouts</strong> — equip agents with skills &amp; config, auto-applied when idle
          </li>
          <li>
            <strong>Session history</strong> — resume any past session in any workspace
          </li>
          <li>
            <strong>Keychain secrets</strong> — credentials never hit disk in plaintext
          </li>
          <li>
            <strong>Fleet-state MCP</strong> — agents can query their own cost &amp; history
          </li>
        </ul>
      </footer>
    </div>
  );
}
