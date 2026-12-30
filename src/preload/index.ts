import { contextBridge, ipcRenderer, IpcRendererEvent, webUtils } from 'electron';
import type {
  Todo, TodoEvent, TodoFilter, InboxCounts, PostTodoInput, UpdateTodoPatch, NotificationRow, NotifySettings, QuietState,
  RuleScope, EffectiveRule, NotifyRule, NotifyLevel, RuleScopeKind, PauseState, Downtime, TodoSource, TodoPriority,
  Automation, RunRow, Proposal, LoadoutAutomationPreview, HostShell, TodoStatus
} from './inboxTypes';
export type {
  Todo, TodoEvent, TodoEventKind, TodoFilter, TodoSource, TodoStatus, TodoPriority, SourceKind,
  InboxCounts, InboxConfig, PostTodoInput, UpdateTodoPatch, NotifyLevel, NotificationKind, RuleScopeKind, DowntimeBypass,
  NotificationRow, NotifyRule, Downtime, PauseState, QuietState, RuleScope, EffectiveRule, NotifySettings,
  Automation, AutomationDef, ParamDef, ParamType, ParamValue, RunRow, RunStatus, StepRunRow, TriggerDef, StepDef,
  Proposal, ProposalItem, ProposalKind, ProposalStatus, ItemDecision, LoadoutAutomationPreview, ScriptStepDef, PromptStepDef, HostShell, ScriptShell
} from './inboxTypes';
import type { ScreenPoint, TabRef, WindowRect, WindowsState } from './windowTypes';
export type { PopoutWindowInfo, ScreenPoint, TabRef, WindowRect, WindowsState } from './windowTypes';
import type { AccountStatus, IdentityChange, SignInStart, SignInPoll } from './identityTypes';
import type { GithubClientIdSetting } from './githubClientId';
import type {
  GithubAccess,
  GithubAccessAnswer,
  GithubAccessRequestView,
  GithubChange,
  GithubClientSecretStatus,
  GithubReadiness,
  GithubRuleCoverage,
  GithubTokenLifetimeOverride,
  GithubTokenLifetimeView,
  GithubWorkspaceAccessView
} from './githubTokenTypes';
import type { WorkspaceNetwork } from './networkPolicy';

/** credentials:lifetimeOverrides: one workspace's active short lifetimes (main: credentialLifetime.ts). */
export interface CredentialLifetimeOverrides {
  workspaceId: string;
  overrides: Array<{ provider: string; seconds: number; until: string; serverExpiry: boolean; note: string }>;
}
import type { NetworkAccessAnswer, NetworkAccessRequestView, NetworkGrant, NetworkGrantsChange } from './networkAccess';
export type { NetworkAccessAnswer, NetworkAccessRequestView, NetworkGrant, NetworkGrantsChange, NetworkScope } from './networkAccess';
export type {
  GithubAccess,
  GithubAccessAnswer,
  GithubAccessLevel,
  GithubAccessRequestView,
  GithubChange,
  GithubClientSecretStatus,
  GithubGrantDuration,
  GithubPermissionWarning,
  GithubReadiness,
  GithubReadinessReason,
  GithubRequestPolicy,
  GithubRule,
  GithubRuleCoverage,
  GithubTokenLifetime,
  GithubTokenLifetimeOverride,
  GithubTokenLifetimeView,
  GithubWorkspaceAccessView,
  RepoVisibility
} from './githubTokenTypes';
import type { AwsChange, AwsRoleUsageView, AwsRoleView, AwsSettingsView, AwsSignInPoll, AwsSignInSettings, AwsSignInStart, AwsStatus, AwsWorkspaceRoleView } from './awsTypes';
export type { AwsChange, AwsRoleUsageView, AwsRoleView, AwsSettingsView, AwsSignInPoll, AwsSignInSettings, AwsSignInStart, AwsStatus, AwsWorkspaceRoleView } from './awsTypes';
export type { GithubClientIdSetting, GithubClientIdSource } from './githubClientId';
export type { AccountStatus, AccountIdentity, AccountSso, SignInStart, SignInPoll } from './identityTypes';
import type { OwnerCostRow, SessionOwner } from './sessionOwner';
export type { OwnerCostRow, SessionOwner } from './sessionOwner';
import type { PtyEndInfo, RemoteAddOptions, RemoteDrain, RemoteLiveSession, RemoteProbe, RemoteRestartOptions, RemoteRestartResult } from './remoteTypes';
import type { RemoteAuthState } from './remoteAuth';
export type { RemoteAuthState, RemoteBlockKind, RemoteConn, RemoteConnKind } from './remoteAuth';
import type { StoreChoice, StoreSettings, StoreStatus } from './storeTypes';
import type { FederatedSearchResult, RemoteSessionsResult, SessionCursor } from './federation';
import type { BackfillCount, BackfillResult, UnpublishResult } from './publish';
import type {
  Federated, RemoteActionResult, RemoteAutomation, RemoteAutomationDetail, RemoteChange, RemoteCounts, RemoteDraft, RemoteProposal, RemoteTodo
} from './remoteAutomations';
export type {
  Federated, RemoteActionErrorKind, RemoteActionResult, RemoteAutomation, RemoteAutomationDetail, RemoteChange, RemoteChangeChannel,
  RemoteCounts, RemoteDraft, RemoteNotice, RemoteOriginInfo, RemoteProposal, RemoteTierName, RemoteTodo
} from './remoteAutomations';
export type { BackfillCount, BackfillResult, UnpublishResult, WorkspacePublish } from './publish';
export type { ImportProgress, StoreChoice, StorePhase, StoreSettings, StoreStatus } from './storeTypes';
export type { PtyEndInfo, RemoteAddOptions, RemoteDrain, RemoteLiveSession, RemoteProbe, RemoteProbeOk, RemoteProbeErr, RemoteProbeErrorKind, RemoteRestartErr, RemoteRestartOptions, RemoteRestartResult, RemoteTier } from './remoteTypes';
export type { ExtraMount } from './extraMounts';
import type { VaultEntry, VaultWorkspaceEdit } from './vaultTypes';
export type { VaultEntry, VaultLine, VaultLineMode, VaultWorkspaceEdit } from './vaultTypes';
export { FLEET_KEYS, FLEET_KEY_NAMES } from './fleetKeys';
export type { FleetKey } from './fleetKeys';
import type { BrowserBounds, BrowserOpenRequest, BrowserTabState } from './browserTypes';
export type { BrowserBounds, BrowserOpenRequest, BrowserTabState } from './browserTypes';

/** Outcome of a `pty:resize`. Lives here because preload is the IPC contract
 *  surface: main imports it type-only, and the renderer picks it up through
 *  `FleetApi = typeof api`. `ok` means the size reached the PTY; `actual` is
 *  the size the PTY reports holding afterwards, when the backend can read it
 *  back (node-pty only). See ipc.ts's handler and #268. */
export interface PtyResizeResult {
  ok: boolean;
  cols: number;
  rows: number;
  actual?: { cols: number; rows: number };
  reason?: 'unknown-handle' | 'not-delivered' | 'error';
}

// Mirrored from src/main/sessions.ts. Kept here as a type-only declaration so
// the preload doesn't reach into main-process code (and so the renderer can
// import it via FleetApi without a separate path mapping).
export interface SessionEntry {
  id: string;
  name: string;
  createdAt: number;
  /**
   * When set, this tab resumes a prior claude session: its first attach
   * spawns `claude --resume <resumeOf>` instead of a fresh claude, and the
   * broker→claude mapping is learned directly (resume appends to the
   * existing transcript, so no 'new-session' event fires). `resumeOf` is the
   * claude session UUID. Persisted so a reattach after the broker died
   * (host reboot) re-resumes the same session.
   */
  resumeOf?: string;
  /** Per-session durable-mirror override; absent = use the workspace default. */
  mirror?: 'on' | 'off';
  /** When true, the tab name tracks Claude's session summary (auto-rename). */
  autoName?: boolean;
  /** 'shell': a container shell tab (D232); 'browser': an in-app browser tab (D229). Neither maps to a transcript. Absent = a Claude session. */
  kind?: 'shell' | 'browser';
  /** Browser tabs: the page to reopen after a restart (http(s) only). */
  url?: string;
}
export interface SessionInventory {
  version: 1;
  sessions: SessionEntry[];
  nextNum: number;
  activeId?: string;
}

/**
 * One row of the Sessions table (#3). Mirrors db.SessionListRow plus the
 * overlaid workspace display fields the main process joins in. The renderer
 * computes the display title as `userSetName ?? aiTitle ?? firstUserMessage
 * ?? '(untitled)'`.
 */
export interface SessionChapter {
  fromTs: number | null;
  toTs: number | null;
  summary: string;
  tags: string[];
  model: string | null;
  generatedAt: number;
}

export interface ContextMessage {
  role: 'user' | 'assistant';
  ts: number;
  text: string;
  isMatch: boolean;
}

export interface SessionListItem {
  id: string;
  workspaceId: string;
  aiTitle: string | null;
  firstUserMessage: string | null;
  userSetName: string | null;
  startedAt: number | null;
  lastActiveAt: number | null;
  eventCount: number;
  usd: number;
  workspaceName: string;
  workspaceColorHue: number | null;
  workspaceState: 'running' | 'paused' | 'stopped' | 'deleted' | 'unreachable';
  /** Latest summary-chapter tags, relevance-ordered; [] when unsummarized. */
  tags: string[];
  /** Started by an automation fresh step, not a terminal tab. */
  headless: boolean;
  /** A background knowledge-capture fork (#483), not a terminal tab. */
  capture: boolean;
  /** Distinct summary chapters; absent on remote rows (none there). */
  chapterCount?: number;
  /** Newest chapter's generation time (epoch ms); null/absent when none. */
  lastSummaryAt?: number | null;
  /** Absent or 'local' for this desktop's rows; a remote workspace id otherwise. */
  origin?: string;
  /** Remote rows: who started the session (remote-workspaces (f)); null when the host has no owner for it. */
  owner?: SessionOwner | null;
}

/**
 * Row shape from the JSONL → SQLite cache. Mirrors db.EventRow with the
 * subset the renderer needs. `rawJsonl` holds the original line so the
 * renderer can pull fields the extract columns don't cover yet.
 */
/**
 * Per-workspace summary for the right-rail observability pane. Reflects
 * the most-recently-active Claude session in the workspace; null when
 * no events have been ingested for that workspace yet.
 */
export interface WorkspaceObservabilitySummary {
  sessionId: string | null;
  title: string | null;
  model: string | null;
  startedAt: number | null;
  lastActiveAt: number | null;
  eventCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  /** Total USD across all events in the session, derived from the pricing table. */
  usd: number;
  /**
   * Tokens consumed by the most recent assistant turn (input + cache_read +
   * cache_creation). Pair with `contextWindowTokens` for the displayed
   * percentage. Null when no assistant event has been seen yet.
   */
  lastTurnContextTokens: number | null;
  /**
   * Effective context window for this session in tokens — 200K for stock
   * Claude 4.x, 1M when the model id carries the `[1m]` marker OR when
   * any observed turn already exceeded 200K (handles the 1M beta header
   * case where the model string itself doesn't change). The terminal-pane
   * context bar divides `lastTurnContextTokens` by this for the fill.
   */
  contextWindowTokens: number;
  topTools: Array<{ name: string; count: number }>;
  /** Recent tool calls with input/duration/status, newest first. */
  recentToolCalls: Array<{
    name: string;
    input: string | null;
    durationMs: number | null;
    status: 'ok' | 'error' | 'pending';
    ts: number | null;
  }>;
  /** Per-turn USD cost over recent turns, oldest→newest (sparkline series). */
  costSeries: number[];
  /** Per-turn total tokens over recent turns, oldest→newest — the cost
   *  sparkline's sibling, shown when the rail's graph is toggled to tokens. */
  tokenSeries: number[];
}

/** One HTTP-serving container port in the rail's Serving section. pid /
 *  cmdline are null when the runner image's broker predates attribution;
 *  sessionId is likewise null on old brokers or orphaned servers. The kill
 *  affordance is always visible — on a pre-KILLPORT broker the kill fails
 *  with an error toast ("runner image too old — recreate the workspace"). */
export interface ServingPort {
  port: number;
  pid: number | null;
  cmdline: string | null;
  /** Broker session id of the tab whose process tree owns the server;
   *  null when the broker couldn't attribute one (orphan, old image). */
  sessionId: string | null;
  firstSeenAt: number;
  /** expose_port label when the port was declared. */
  label?: string | null;
}

/** Preview popup cue: a declared port began serving, or the undeclared fallback fired. */
export interface PortDetected {
  workspaceId: string;
  port: number;
  label: string | null;
  reason: string | null;
  cmdline: string | null;
  declared: boolean;
}

export type PortOpenVia = 'popup' | 'rail' | 'fallback';

export interface ObservabilityCost {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  usd: number;
}

export interface ObservabilityEventRow {
  id: number;
  sessionId: string;
  workspaceName: string;
  ts: number | null;
  type: string;
  subtype: string | null;
  uuid: string | null;
  parentUuid: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadInputTokens: number | null;
  cacheCreationInputTokens: number | null;
  serviceTier: string | null;
  toolName: string | null;
  rawJsonl: string;
}

/** Which Claude plan the observability rail's usage bar measures spend against. */
export type UsageBudgetPreset = 'pro' | 'max5' | 'max20' | 'custom';

/** Resolved plan-usage budget (mirrors `ResolvedUsageBudget` in main/config). */
export interface UsageBudget {
  preset: UsageBudgetPreset;
  customTokens: number;
  /** Effective allowance after resolving preset → tokens (0 hides the % bar). */
  allowanceTokens: number;
  windowHours: number;
  presets: Record<Exclude<UsageBudgetPreset, 'custom'>, number>;
}

/** Display preferences (mirrors `UiPrefs` in main/config). 0 = unlimited. */
export interface UiPrefs {
  showBudgetBar: boolean;
  showSessionCost: boolean;
  maxSessions: number;
  maxSessionAgeDays: number;
}

/** Perf-telemetry status snapshot (mirrors `PerfStatus` in main/perf). */
export interface PerfStatusPayload {
  enabled: boolean;
  source: 'settings' | 'env-override';
  otlp: { enabled: boolean; endpoint: string | null; source: 'settings' | 'env' };
  eventCounts: Record<string, number>;
}

const api = {
  app: {
    mockMode: (): Promise<boolean> => ipcRenderer.invoke('app:mockMode'),
    platform: (): Promise<NodeJS.Platform> => Promise.resolve(process.platform),
    /**
     * Forward a renderer-side error into the main process's error.log.
     * Called automatically by the global onerror/onunhandledrejection
     * handlers wired in src/renderer/src/main.tsx; callers can also use
     * it manually around a known-risky operation.
     */
    logError: (payload: {
      type: string;
      message: string;
      /** Omitted ⇒ 'error' in the sink. Set 'info'/'warn' for diagnostics that
       *  are lifecycle records rather than failures, so they don't bury real
       *  errors in the log. */
      level?: 'error' | 'warn' | 'info';
      stack?: string;
      extra?: Record<string, unknown>;
    }): Promise<void> => ipcRenderer.invoke('app:logError', payload),
    /** Absolute path of the error.log file (so we can surface it in the UI later). */
    errorLogPath: (): Promise<string> => ipcRenderer.invoke('app:errorLogPath'),
    /** Open error.log in the OS default app — the MCP-unreachable toast's action. */
    openErrorLog: (): Promise<string> => ipcRenderer.invoke('app:openErrorLog'),
    /** Quit and start again (Settings → Storage applies at restart). */
    relaunch: (): Promise<void> => ipcRenderer.invoke('app:relaunch'),
    /** Current host MCP listener health, for a window mounting mid-outage. */
    getMcpStatus: (): Promise<{ ok: boolean; detail?: string }> =>
      ipcRenderer.invoke('mcp:status:get'),
    /** Subscribe to host MCP listener health changes (drives the sticky "MCP
     *  unreachable" toast). Returns an unsubscribe function. */
    onMcpStatus: (cb: (s: { ok: boolean; detail?: string }) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, s: { ok: boolean; detail?: string }): void => cb(s);
      ipcRenderer.on('mcp:status', handler);
      return () => ipcRenderer.removeListener('mcp:status', handler);
    }
  },
  workspace: {
    backendReady: (): Promise<boolean> => ipcRenderer.invoke('workspace:ping'),
    list: () => ipcRenderer.invoke('workspace:list'),
    create: (input: unknown) => ipcRenderer.invoke('workspace:create', input),
    /** Start an existing workspace by id. Returns null if no container exists for that id. */
    start: (id: string) => ipcRenderer.invoke('workspace:start', id),
    getManifest: (id: string) => ipcRenderer.invoke('workspace:getManifest', id),
    /** Update an existing workspace's manifest in place. Container is not touched — caller starts/stops separately. */
    writeManifest: (spec: unknown): Promise<void> =>
      ipcRenderer.invoke('workspace:writeManifest', spec),
    stop: (containerId: string) => ipcRenderer.invoke('workspace:stop', containerId),
    pause: (containerId: string) => ipcRenderer.invoke('workspace:pause', containerId),
    remove: (containerId: string, opts?: { deleteState?: boolean; id?: string }) =>
      ipcRenderer.invoke('workspace:remove', containerId, opts),
    ensureImage: async (
      onProgress: (p: { message: string }) => void,
      image?: string
    ): Promise<void> => {
      const channelId = globalThis.crypto.randomUUID();
      const channel = `workspace:ensureImage:progress:${channelId}`;
      const handler = (_e: IpcRendererEvent, p: { message: string }) => onProgress(p);
      ipcRenderer.on(channel, handler);
      try {
        await ipcRenderer.invoke('workspace:ensureImage', channelId, image);
      } finally {
        ipcRenderer.removeListener(channel, handler);
      }
    },
    /**
     * Pull the workspace's image and report whether a stopped container is now
     * running a stale image (a newer one landed) — the cue to recreate it on
     * resume so the update takes effect. Streams pull progress like ensureImage.
     */
    resumeImageStale: async (
      id: string,
      onProgress: (p: { message: string }) => void
    ): Promise<boolean> => {
      const channelId = globalThis.crypto.randomUUID();
      const channel = `workspace:ensureImage:progress:${channelId}`;
      const handler = (_e: IpcRendererEvent, p: { message: string }) => onProgress(p);
      ipcRenderer.on(channel, handler);
      try {
        return await ipcRenderer.invoke('workspace:resumeImageStale', channelId, id);
      } finally {
        ipcRenderer.removeListener(channel, handler);
      }
    }
  },
  local: {
    /** Installed WSL distros (win32; empty elsewhere) — populates the launcher picker (#253). */
    listWslDistros: (): Promise<{ distros: string[]; defaultDistro: string | null }> =>
      ipcRenderer.invoke('local:listWslDistros'),
    /** Probe one distro for shells/login shell/$HOME/claude/interop (#253). */
    probeWslDistro: (
      distro: string
    ): Promise<{
      shells: string[];
      loginShell: string;
      home: string;
      claudePath: string | null;
      interopEnabled: boolean;
    }> => ipcRenderer.invoke('local:probeWslDistro', distro)
  },
  images: {
    list: () => ipcRenderer.invoke('images:list'),
    remove: (ref: string) => ipcRenderer.invoke('images:remove', ref)
  },
  /** Cross-workspace committee control (#119). `callerId` is the workspace
   *  acting as manager; the host gates every call via assertControl. */
  inbox: {
    list: (filter?: TodoFilter): Promise<Todo[]> => ipcRenderer.invoke('inbox:list', filter),
    get: (id: string): Promise<{ todo: Todo; events: TodoEvent[] } | null> => ipcRenderer.invoke('inbox:get', id),
    create: (input: PostTodoInput): Promise<Todo> => ipcRenderer.invoke('inbox:create', input),
    update: (id: string, patch: UpdateTodoPatch): Promise<Todo> => ipcRenderer.invoke('inbox:update', id, patch),
    counts: (): Promise<InboxCounts> => ipcRenderer.invoke('inbox:counts'),
    onChanged: (cb: (counts: InboxCounts) => void): (() => void) => {
      const channel = 'inbox:changed';
      const handler = (_e: IpcRendererEvent, payload: { counts: InboxCounts }): void => cb(payload.counts);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    }
  },
  notifications: {
    list: (filter?: 'all' | 'delivered' | 'held', limit?: number): Promise<NotificationRow[]> =>
      ipcRenderer.invoke('notifications:list', filter, limit),
    settings: (): Promise<NotifySettings> => ipcRenderer.invoke('notifications:settings'),
    quietState: (): Promise<QuietState> => ipcRenderer.invoke('notifications:quietState'),
    scopesFor: (item: { source: TodoSource; dedupeKey: string | null; tags: string[] }): Promise<RuleScope[]> =>
      ipcRenderer.invoke('notifications:scopesFor', item),
    effective: (item: { priority: TodoPriority; source: TodoSource; dedupeKey: string | null; tags: string[] }): Promise<EffectiveRule> =>
      ipcRenderer.invoke('notifications:effective', item),
    effectiveMany: (
      items: Array<{ id: string; priority: TodoPriority; source: TodoSource; dedupeKey: string | null; tags: string[] }>
    ): Promise<Record<string, EffectiveRule>> => ipcRenderer.invoke('notifications:effectiveMany', items),
    setRule: (r: { scopeKind: RuleScopeKind; scopeValue: string; level: NotifyLevel; snoozeUntil?: number | null }): Promise<NotifyRule> =>
      ipcRenderer.invoke('notifications:setRule', r),
    removeRule: (id: string): Promise<void> => ipcRenderer.invoke('notifications:removeRule', id),
    setDefaultLevel: (level: NotifyLevel): Promise<void> => ipcRenderer.invoke('notifications:setDefaultLevel', level),
    pause: (p: { until: number | null; letUrgent: boolean }): Promise<PauseState> => ipcRenderer.invoke('notifications:pause', p),
    resume: (): Promise<null> => ipcRenderer.invoke('notifications:resume'),
    saveDowntime: (d: Omit<Downtime, 'id'> & { id?: string }): Promise<Downtime> => ipcRenderer.invoke('notifications:saveDowntime', d),
    removeDowntime: (id: string): Promise<void> => ipcRenderer.invoke('notifications:removeDowntime', id),
    test: (): Promise<NotificationRow> => ipcRenderer.invoke('notifications:test'),
    setViewing: (v: { workspaceId: string | null; inboxOpen: boolean }): Promise<void> => ipcRenderer.invoke('notifications:setViewing', v),
    permission: (): Promise<{ supported: boolean }> => ipcRenderer.invoke('notifications:permission'),
    onChanged: (cb: (q: QuietState) => void): (() => void) => {
      const h = (_e: IpcRendererEvent, q: QuietState): void => cb(q);
      ipcRenderer.on('notifications:changed', h);
      return () => ipcRenderer.removeListener('notifications:changed', h);
    },
    onToast: (cb: (n: NotificationRow) => void): (() => void) => {
      const h = (_e: IpcRendererEvent, n: NotificationRow): void => cb(n);
      ipcRenderer.on('notifications:toast', h);
      return () => ipcRenderer.removeListener('notifications:toast', h);
    },
    onOpen: (cb: (t: { notificationId: string; todoId: string | null; workspaceId: string | null; kind: string }) => void): (() => void) => {
      const h = (_e: IpcRendererEvent, t: { notificationId: string; todoId: string | null; workspaceId: string | null; kind: string }): void => cb(t);
      ipcRenderer.on('notifications:open', h);
      return () => ipcRenderer.removeListener('notifications:open', h);
    }
  },
  automations: {
    list: (): Promise<Automation[]> => ipcRenderer.invoke('automations:list'),
    get: (id: string): Promise<{ automation: Automation; runs: RunRow[]; yaml: string; versions: number[] } | null> =>
      ipcRenderer.invoke('automations:get', id),
    validate: (text: string): Promise<{ ok: boolean; errors: string[] }> => ipcRenderer.invoke('automations:validate', text),
    create: (text: string): Promise<Automation> => ipcRenderer.invoke('automations:create', text),
    update: (id: string, text: string): Promise<Automation> => ipcRenderer.invoke('automations:update', id, text),
    setEnabled: (id: string, enabled: boolean): Promise<void> => ipcRenderer.invoke('automations:setEnabled', id, enabled),
    remove: (id: string): Promise<void> => ipcRenderer.invoke('automations:remove', id),
    run: (id: string, args: Record<string, unknown>): Promise<RunRow> => ipcRenderer.invoke('automations:run', id, args),
    starter: (): Promise<string> => ipcRenderer.invoke('automations:starter'),
    /** Shells this computer can run `runIn: host` steps with (#407). */
    hostShells: (): Promise<HostShell[]> => ipcRenderer.invoke('automations:hostShells'),
    roleWorkspace: (): Promise<string | null> => ipcRenderer.invoke('automations:roleWorkspace'),
    setRole: (workspaceId: string | null): Promise<string | null> => ipcRenderer.invoke('automations:setRole', workspaceId),
    discuss: (proposalId: string): Promise<string> => ipcRenderer.invoke('automations:discuss', proposalId),
    draft: (description: string): Promise<string> => ipcRenderer.invoke('automations:draft', description),
    askChange: (id: string, change: string): Promise<string> => ipcRenderer.invoke('automations:askChange', id, change),
    /** Drafts locally for a remote workspace (D127); automationId asks for a change. Resolves to the local automations workspace id. */
    draftRemote: (origin: string, text: string, automationId: string | null): Promise<string> =>
      ipcRenderer.invoke('automations:draftRemote', origin, text, automationId),
    remoteDrafts: (): Promise<RemoteDraft[]> => ipcRenderer.invoke('automations:remoteDrafts'),
    dismissRemoteDraft: (id: string): Promise<void> => ipcRenderer.invoke('automations:dismissRemoteDraft', id),
    onChanged: (cb: () => void): (() => void) => {
      const h = (): void => cb();
      ipcRenderer.on('automations:changed', h);
      return () => ipcRenderer.removeListener('automations:changed', h);
    }
  },
  proposals: {
    list: (): Promise<Proposal[]> => ipcRenderer.invoke('proposals:list'),
    yaml: (id: string, index: number): Promise<string | null> => ipcRenderer.invoke('proposals:yaml', id, index),
    approve: (id: string, opts?: { accept?: number[]; editedYaml?: string; editedIndex?: number }): Promise<Proposal> =>
      ipcRenderer.invoke('proposals:approve', id, opts),
    reject: (id: string, note: string | null): Promise<Proposal> => ipcRenderer.invoke('proposals:reject', id, note),
    revert: (id: string, index: number): Promise<Proposal> => ipcRenderer.invoke('proposals:revert', id, index),
    refine: (id: string, index: number, change: string): Promise<string> => ipcRenderer.invoke('proposals:refine', id, index, change),
    onChanged: (cb: () => void): (() => void) => {
      const h = (): void => cb();
      ipcRenderer.on('proposals:changed', h);
      return () => ipcRenderer.removeListener('proposals:changed', h);
    }
  },
  presence: {
    getKeepRunning: (): Promise<boolean> => ipcRenderer.invoke('presence:getKeepRunning'),
    setKeepRunning: (v: boolean): Promise<void> => ipcRenderer.invoke('presence:setKeepRunning', v),
    onOpenInbox: (cb: () => void): (() => void) => {
      const h = (): void => cb();
      ipcRenderer.on('presence:openInbox', h);
      return () => ipcRenderer.removeListener('presence:openInbox', h);
    }
  },
  committee: {
    pause: (callerId: string, targetId: string): Promise<{ id: string; paused: true }> =>
      ipcRenderer.invoke('committee:pause', callerId, targetId),
    unpause: (callerId: string, targetId: string): Promise<{ id: string; running: true }> =>
      ipcRenderer.invoke('committee:unpause', callerId, targetId),
    post: (
      callerId: string,
      targetId: string,
      message: string
    ): Promise<{ id: string; via: 'attached' | 'headless'; brokerSessionId?: string }> =>
      ipcRenderer.invoke('committee:post', callerId, targetId, message),
    collect: (
      callerId: string,
      targetId: string,
      since?: number
    ): Promise<{
      id: string;
      sessionId: string | null;
      cursor: number;
      turns: Array<{ id: number; ts: number | null; role: string; text: string }>;
    }> => ipcRenderer.invoke('committee:collect', callerId, targetId, since),
    status: (
      callerId: string,
      targetId: string
    ): Promise<{
      id: string;
      name: string;
      description?: string;
      labels: string[];
      roleHint?: string;
      installedLoadouts: Array<{ id: string; title: string }>;
      paused: boolean;
      busy: boolean;
      stalled: boolean;
      lastActiveAt: number | null;
    }> => ipcRenderer.invoke('committee:status', callerId, targetId),
    /** Discover experts that have opted in to `callerId` (reachable + acceptFrom
     *  names it), with metadata, liveness, and whether a grant is held. */
    roster: (
      callerId: string
    ): Promise<
      Array<{
        id: string;
        name: string;
        description?: string;
        labels: string[];
        roleHint?: string;
        installedLoadouts: Array<{ id: string; title: string }>;
        status: { paused: boolean; busy: boolean; stalled: boolean; lastActiveAt: number | null };
        grant: { controllable: boolean; verbs: Array<'read' | 'post' | 'pause'> };
      }>
    > => ipcRenderer.invoke('committee:roster', callerId),
    /** Subscribe to committee messages injected into a workspace (#123) so its
     *  tab can show a `[committee]` toast. Returns an unsubscribe. */
    onInbound: (cb: (workspaceId: string, message: string) => void): (() => void) => {
      const channel = 'committee:inbound';
      const handler = (_e: IpcRendererEvent, payload: { workspaceId: string; message: string }): void =>
        cb(payload.workspaceId, payload.message);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    }
  },
  sessions: {
    /** A local session's summary chapters, de-duplicated by window, oldest first. */
    chapters: (sessionId: string): Promise<SessionChapter[]> => ipcRenderer.invoke('sessions:chapters', sessionId),
    read: (workspaceId: string): Promise<SessionInventory> =>
      ipcRenderer.invoke('sessions:read', workspaceId),
    write: (workspaceId: string, inventory: SessionInventory): Promise<void> =>
      ipcRenderer.invoke('sessions:write', workspaceId, inventory),
    /** Another window wrote a workspace's inventory (pop-out windows share it). */
    onChanged: (cb: (workspaceId: string, inventory: SessionInventory) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, workspaceId: string, inventory: SessionInventory): void => cb(workspaceId, inventory);
      ipcRenderer.on('sessions:changed', handler);
      return () => ipcRenderer.removeListener('sessions:changed', handler);
    },
    /** A new shell tab id for a container workspace; rejects for other kinds or a runner image without shell support. */
    createShell: (workspaceId: string): Promise<{ id: string }> =>
      ipcRenderer.invoke('sessions:createShell', workspaceId),
    /**
     * Sessions table (#3). Omit `workspaceId` for the global list; pass it to
     * scope to one workspace. Returns newest-active first, with sessions whose
     * workspace was deleted already filtered out.
     */
    list: (workspaceId?: string): Promise<SessionListItem[]> =>
      ipcRenderer.invoke('sessions:list', workspaceId),
    /** Remote pages for the Sessions list (remote-workspaces (d)); local rows stay in `list`. */
    listRemote: (req?: { origin: string; after?: SessionCursor }): Promise<RemoteSessionsResult<SessionListItem>> =>
      ipcRenderer.invoke('sessions:listRemote', req),
    /** Set (empty string clears) the manual name override for a session. */
    rename: (sessionId: string, name: string): Promise<void> =>
      ipcRenderer.invoke('sessions:rename', sessionId, name),
    /** Drop a session from the cache and delete its on-disk transcript. */
    delete: (workspaceId: string, sessionId: string): Promise<void> =>
      ipcRenderer.invoke('sessions:delete', workspaceId, sessionId),
    /**
     * Bring the session's workspace container up (unpause/start/no-op) and
     * return its containerId so the renderer can open a resume tab. Null when
     * the container is gone and can't be brought up here.
     */
    resume: (workspaceId: string): Promise<{ containerId: string } | null> =>
      ipcRenderer.invoke('sessions:resume', workspaceId)
  },
  history: {
    /** Transcript search, local plus the remotes in scope, merged by score. */
    search: (query: string, opts: { scope: 'all' | string; limit?: number }): Promise<FederatedSearchResult> =>
      ipcRenderer.invoke('history:search', query, opts),
    /** Text messages around a local turn result at `ts` (before/after default 2, max 5). */
    context: (sessionId: string, ts: number, opts?: { before?: number; after?: number }): Promise<ContextMessage[]> =>
      ipcRenderer.invoke('history:context', sessionId, ts, opts)
  },
  fs: {
    isDirectory: (path: string): Promise<boolean> => ipcRenderer.invoke('fs:isDirectory', path),
    mkdirp: (path: string): Promise<void> => ipcRenderer.invoke('fs:mkdirp', path),
    /** Reveal a host path in the OS file manager. Resolves '' on success, else an error string.
     *  `distro` names the WSL distro a Linux path lives in (wsl-launcher
     *  workspaces); omit it for ordinary host paths. */
    openPath: (path: string, distro?: string): Promise<string> =>
      ipcRenderer.invoke('fs:openPath', path, distro)
  },
  files: {
    /**
     * Resolve the host path of a dragged OS File. `webUtils.getPathForFile`
     * replaces the removed `File.path` property and must be called in the
     * preload (the renderer has no access to webUtils). Returns '' for
     * non-OS-file drops (synthetic File objects from web/text drags).
     */
    getPathForFile: (file: File): string => {
      try {
        return webUtils.getPathForFile(file);
      } catch {
        return '';
      }
    },
    /** OS file drag → saved paths the agent can open (backend-aware, #393). */
    dropOsFiles: (workspaceId: string, sourcePaths: string[]): Promise<string[]> =>
      ipcRenderer.invoke('files:dropOsFiles', workspaceId, sourcePaths),
    /** Clipboard image / inline bytes → saved agent-visible path (#393). */
    dropBytes: (
      workspaceId: string,
      payload: { suggestedName?: string; mime?: string; bytes: Uint8Array }
    ): Promise<string> => ipcRenderer.invoke('files:dropBytes', workspaceId, payload),
    /** Dragged web URL (fetched in main) → saved agent-visible path (#393). */
    dropUrl: (workspaceId: string, url: string): Promise<string> =>
      ipcRenderer.invoke('files:dropUrl', workspaceId, url),
    /** Dragged text/HTML → saved agent-visible path (#393). */
    dropText: (
      workspaceId: string,
      payload: { mime: 'text/plain' | 'text/html'; text: string }
    ): Promise<string> => ipcRenderer.invoke('files:dropText', workspaceId, payload)
  },
  loadouts: {
    /** Loadout library (#16-followup): browse, inspect, install/uninstall. */
    list: (): Promise<unknown[]> => ipcRenderer.invoke('loadouts:list'),
    get: (id: string): Promise<unknown> => ipcRenderer.invoke('loadouts:get', id),
    openFolder: (id: string): Promise<string> => ipcRenderer.invoke('loadouts:openFolder', id),
    install: (
      workspaceId: string,
      loadoutId: string,
      opts?: { source?: string; version?: string; force?: boolean; automations?: string[]; allowHost?: boolean; adopt?: string[] }
    ): Promise<
      | { status: 'installed'; conflicts: string[]; scripts: Array<{ label: string; status: 'ran' | 'skipped' | 'failed' }> }
      | { status: 'needs-confirm'; reason: string }
    > =>
      ipcRenderer.invoke('loadouts:install', workspaceId, loadoutId, opts),
    /** The automations a loadout ships, as they'd install into this workspace (#407 Phase 8). */
    automations: (workspaceId: string, loadoutId: string, allowHost?: boolean): Promise<LoadoutAutomationPreview[]> =>
      ipcRenderer.invoke('loadouts:automations', workspaceId, loadoutId, allowHost),
    uninstall: (workspaceId: string, loadoutId: string): Promise<void> =>
      ipcRenderer.invoke('loadouts:uninstall', workspaceId, loadoutId),
    catalog: (
      workspaceId?: string
    ): Promise<
      Array<{
        id: string;
        title: string;
        description: string;
        tags: string[];
        version: string;
        remoteVersion?: string;
        present: boolean;
        installed: boolean;
        installedVersion?: string;
        conflicts: number;
        updateAvailable: boolean;
        favorited: boolean;
        sources: string[];
      }>
    > => ipcRenderer.invoke('loadouts:catalog', workspaceId),
    /** Sources whose last catalog refresh failed; `error` follows the sourceErrors.ts contract. */
    sourceErrors: (): Promise<Array<{ source: string; error: string }>> => ipcRenderer.invoke('loadouts:sourceErrors'),
    /** Per-file state of a loadout against a workspace (review "Files written"). */
    fileStatus: (
      workspaceId: string,
      loadoutId: string
    ): Promise<Array<{ path: string; state: 'new' | 'installed' | 'update' | 'conflict' | 'block' }>> =>
      ipcRenderer.invoke('loadouts:fileStatus', workspaceId, loadoutId),
    /** Workspace vs incoming text of one loadout file (conflict diff); null = absent or too large. */
    fileDiff: (
      workspaceId: string,
      loadoutId: string,
      path: string
    ): Promise<{ current: string | null; incoming: string | null }> =>
      ipcRenderer.invoke('loadouts:fileDiff', workspaceId, loadoutId, path),
    /** Installed loadout ids with a newer remote version, per workspace id (background check, every 30 min). */
    updates: (): Promise<Record<string, string[]>> => ipcRenderer.invoke('loadouts:updates'),
    onUpdatesChanged: (cb: (updates: Record<string, string[]>) => void): (() => void) => {
      const h = (_e: unknown, u: Record<string, string[]>): void => cb(u);
      ipcRenderer.on('loadouts:updatesChanged', h);
      return () => ipcRenderer.removeListener('loadouts:updatesChanged', h);
    },
    setFavorite: (id: string, on: boolean): Promise<string[]> =>
      ipcRenderer.invoke('loadouts:setFavorite', id, on),
    /** Configured sources; `hasCredential` says a vault token exists — the token itself never crosses IPC (#444). */
    listSources: (): Promise<Array<{ base: string; hasCredential: boolean; username?: string }>> =>
      ipcRenderer.invoke('loadouts:listSources'),
    /** Rejects with `needs-credential: <base>` / `credential-rejected: <base> (HTTP <n>)` (see sourceErrors.ts). */
    addSource: (
      base: string,
      cred?: { token: string; username?: string }
    ): Promise<Array<{ id: string; title: string; description: string; tags: string[]; version: string }>> =>
      ipcRenderer.invoke('loadouts:addSource', base, cred),
    /** Set/replace (or with null remove) a source's token, then refresh it. Write-only: no read path. */
    setSourceCredential: (
      base: string,
      cred: { token: string; username?: string } | null
    ): Promise<Array<{ id: string; title: string; description: string; tags: string[]; version: string }>> =>
      ipcRenderer.invoke('loadouts:setSourceCredential', base, cred),
    removeSource: (base: string): Promise<void> => ipcRenderer.invoke('loadouts:removeSource', base),
    refreshSource: (
      base: string
    ): Promise<Array<{ id: string; title: string; description: string; tags: string[]; version: string }>> =>
      ipcRenderer.invoke('loadouts:refreshSource', base)
  },
  config: {
    /** App-level settings: the fleet root, its derived shared folder, and the
     *  hardware-acceleration toggle. */
    get: (): Promise<{
      fleetRoot: string;
      sharedDir: string;
      disableHardwareAcceleration: boolean;
      terminalRenderer: 'dom' | 'canvas' | 'webgl';
      /** Remembered raw-PTY-capture directory, kept even while off (#268). */
      capturePty: string;
      /** Whether capture is currently switched on. */
      captureEnabled: boolean;
      autoReloadLoadouts: boolean;
      usageBudget: UsageBudget;
      uiPrefs: UiPrefs;
      perfTelemetry: boolean;
      perfOtlp: { enabled: boolean; endpoint: string };
      knowledgeCapture: boolean;
      knowledgeCaptureDailyCap: number;
    }> => ipcRenderer.invoke('config:get'),
    /** config.json's path when it isn't valid JSON (settings run on defaults
     *  and can't be saved), else null. */
    unreadablePath: (): Promise<string | null> => ipcRenderer.invoke('config:unreadablePath'),
    setFleetRoot: (path: string): Promise<{ fleetRoot: string; sharedDir: string }> =>
      ipcRenderer.invoke('config:setFleetRoot', path),
    setHardwareAccelDisabled: (
      disabled: boolean
    ): Promise<{ disableHardwareAcceleration: boolean }> =>
      ipcRenderer.invoke('config:setHardwareAccelDisabled', disabled),
    /** App-level default terminal renderer: 'dom' (default), 'canvas', or
     *  'webgl'. Applies to panes mounted after the change, not live ones. A
     *  workspace can override it; see terminalRendererFor (#268). */
    setTerminalRenderer: (renderer: 'dom' | 'canvas' | 'webgl') =>
      ipcRenderer.invoke('config:setTerminalRenderer', renderer),
    /** Set the raw-PTY-capture directory. Remembered while capture is off, so
     *  the toggle doesn't discard it. Applies to terminals attached after the
     *  change — no restart needed. */
    setCapturePty: (dir: string): Promise<{ capturePty: string }> =>
      ipcRenderer.invoke('config:setCapturePty', dir),
    /** Switch raw PTY capture on/off, keeping the configured directory. */
    setCaptureEnabled: (enabled: boolean): Promise<{ captureEnabled: boolean }> =>
      ipcRenderer.invoke('config:setCaptureEnabled', enabled),
    /** Effective renderer for one workspace's panes — the workspace's own
     *  setting if it has one, otherwise the app-level default. */
    terminalRendererFor: (workspaceId: string): Promise<'dom' | 'canvas' | 'webgl'> =>
      ipcRenderer.invoke('config:terminalRendererFor', workspaceId),
    setAutoReloadLoadouts: (enabled: boolean): Promise<{ autoReloadLoadouts: boolean }> =>
      ipcRenderer.invoke('config:setAutoReloadLoadouts', enabled),
    setUsageBudget: (
      preset: UsageBudgetPreset,
      customTokens: number
    ): Promise<{ usageBudget: UsageBudget }> =>
      ipcRenderer.invoke('config:setUsageBudget', preset, customTokens),
    setUiPrefs: (prefs: Partial<UiPrefs>): Promise<{ uiPrefs: UiPrefs }> =>
      ipcRenderer.invoke('config:setUiPrefs', prefs),
    setPerfTelemetry: (enabled: boolean): Promise<PerfStatusPayload> =>
      ipcRenderer.invoke('config:setPerfTelemetry', enabled),
    setPerfOtlp: (enabled: boolean, endpoint: string): Promise<PerfStatusPayload> =>
      ipcRenderer.invoke('config:setPerfOtlp', enabled, endpoint),
    /** Global knowledge-capture switch (#483); default on. A per-workspace
     *  manifest flag can still disable capture for one workspace. */
    setKnowledgeCapture: (enabled: boolean): Promise<void> =>
      ipcRenderer.invoke('config:setKnowledgeCapture', enabled),
    /** App-wide daily cap on knowledge-capture runs (#483 §5a); clamped 0–500 in main. */
    setKnowledgeCaptureDailyCap: (n: number): Promise<void> =>
      ipcRenderer.invoke('config:setKnowledgeCaptureDailyCap', n),
    /** Settings → Account: the effective GitHub OAuth client id and where it came from. */
    getGithubClientId: (): Promise<GithubClientIdSetting> => ipcRenderer.invoke('config:getGithubClientId'),
    /** Save (or clear, with null) the config value. Rejects on an invalid id or while the env var is set. */
    setGithubClientId: (value: string | null): Promise<GithubClientIdSetting> =>
      ipcRenderer.invoke('config:setGithubClientId', value)
  },
  usage: {
    /** Total tokens spent across the fleet in the trailing rolling window —
     *  the plan-usage bar's numerator. Poll it; the allowance is in config. */
    rollingSpend: (): Promise<{ spentTokens: number; windowHours: number }> =>
      ipcRenderer.invoke('usage:rollingSpend')
  },
  dialog: {
    pickDirectory: (defaultPath?: string): Promise<string | null> =>
      ipcRenderer.invoke('dialog:pickDirectory', defaultPath)
  },
  clipboard: {
    write: (text: string): Promise<void> => ipcRenderer.invoke('clipboard:write', text),
    read: (): Promise<string> => ipcRenderer.invoke('clipboard:read'),
    /** Image on the clipboard as PNG bytes, or null. For Ctrl+V image drops. */
    readImage: (): Promise<{ bytes: Uint8Array; mime: string } | null> =>
      ipcRenderer.invoke('clipboard:readImage')
  },
  menu: {
    showTerminalContextMenu: (
      opts: { hasSelection: boolean }
    ): Promise<'copy' | 'paste' | 'selectAll' | null> =>
      ipcRenderer.invoke('menu:showTerminalContextMenu', opts)
  },
  vault: {
    /** Probe whether the OS keychain is reachable. Cached after first call. */
    available: (): Promise<boolean> => ipcRenderer.invoke('vault:available'),
    /** Never includes a secret key's value. */
    list: (): Promise<VaultEntry[]> => ipcRenderer.invoke('vault:list'),
    /** `workspaceId: null` reveals the root value. */
    reveal: (key: string, workspaceId: string | null): Promise<string | null> =>
      ipcRenderer.invoke('vault:reveal', key, workspaceId),
    putKey: (a: { key: string; secret: boolean; tags: string[]; rootValue?: string | null }): Promise<void> =>
      ipcRenderer.invoke('vault:putKey', a),
    renameKey: (key: string, next: string): Promise<void> => ipcRenderer.invoke('vault:renameKey', key, next),
    deleteKey: (key: string): Promise<void> => ipcRenderer.invoke('vault:deleteKey', key),
    setLine: (key: string, workspaceId: string, line: { mode: 'inherit' } | { mode: 'override'; value: string }): Promise<void> =>
      ipcRenderer.invoke('vault:setLine', key, workspaceId, line),
    removeLine: (key: string, workspaceId: string): Promise<void> => ipcRenderer.invoke('vault:removeLine', key, workspaceId),
    copyWorkspace: (from: string, to: string): Promise<void> => ipcRenderer.invoke('vault:copyWorkspace', from, to),
    applyWorkspaceEdits: (workspaceId: string, edits: VaultWorkspaceEdit[]): Promise<void> =>
      ipcRenderer.invoke('vault:applyWorkspaceEdits', workspaceId, edits),
    deleteAllForWorkspace: (workspaceId: string): Promise<void> =>
      ipcRenderer.invoke('vault:deleteAllForWorkspace', workspaceId),
    /** Any vault write landed; refetch `workspace:list` (`envStale`) and `vault:list`. */
    onChanged: (cb: () => void): (() => void) => {
      const h = () => cb();
      ipcRenderer.on('vault:changed', h);
      return () => ipcRenderer.removeListener('vault:changed', h);
    }
  },
  identity: {
    /** Signed-in GitHub account (never the token). `refresh` re-verifies with GitHub. */
    status: (opts?: { refresh?: boolean }): Promise<AccountStatus> =>
      ipcRenderer.invoke('identity:status', { refresh: opts?.refresh === true }),
    /** Start the device flow. Rejects with `not-configured: …` when no client id resolves. */
    signInStart: (): Promise<SignInStart> => ipcRenderer.invoke('identity:signInStart'),
    /** One poll step; await it, then call again after `intervalMs` while `pending`. */
    signInPoll: (): Promise<SignInPoll> => ipcRenderer.invoke('identity:signInPoll'),
    signInCancel: (): Promise<void> => ipcRenderer.invoke('identity:signInCancel'),
    /** Delete the token from this computer's vault. */
    signOut: (): Promise<void> => ipcRenderer.invoke('identity:signOut'),
    /** The stored GitHub token changed. Never carries the token. */
    onChanged: (cb: (c: IdentityChange) => void): (() => void) => {
      const h = (_e: unknown, c: IdentityChange): void => cb(c);
      ipcRenderer.on('identity:changed', h);
      return () => ipcRenderer.removeListener('identity:changed', h);
    }
  },
  network: {
    /** A container workspace's network policy and mode (defaults filled in). */
    get: (workspaceId: string): Promise<WorkspaceNetwork> => ipcRenderer.invoke('network:get', workspaceId),
    /** Saves and applies live through the gateway (no restart); resolves with the normalized policy. */
    set: (workspaceId: string, network: WorkspaceNetwork): Promise<WorkspaceNetwork> => ipcRenderer.invoke('network:set', workspaceId, network),
    onChanged: (cb: (c: { workspaceId: string; network: WorkspaceNetwork }) => void): (() => void) => {
      const h = (_e: unknown, c: { workspaceId: string; network: WorkspaceNetwork }): void => cb(c);
      ipcRenderer.on('network:changed', h);
      return () => ipcRenderer.removeListener('network:changed', h);
    },
    /** Network access requests waiting for an answer. */
    accessRequests: (): Promise<NetworkAccessRequestView[]> => ipcRenderer.invoke('network:accessRequests'),
    answerAccessRequest: (requestId: string, answer: NetworkAccessAnswer): Promise<void> =>
      ipcRenderer.invoke('network:answerAccessRequest', requestId, answer),
    onAccessRequests: (cb: (list: NetworkAccessRequestView[]) => void): (() => void) => {
      const h = (_e: unknown, list: NetworkAccessRequestView[]): void => cb(list);
      ipcRenderer.on('network:accessRequests', h);
      return () => ipcRenderer.removeListener('network:accessRequests', h);
    },
    /** A container workspace's live temporary grants. */
    grants: (workspaceId: string): Promise<NetworkGrant[]> => ipcRenderer.invoke('network:grants', workspaceId),
    revokeGrant: (workspaceId: string, grantId: string): Promise<void> => ipcRenderer.invoke('network:revokeGrant', workspaceId, grantId),
    onGrantsChanged: (cb: (c: NetworkGrantsChange) => void): (() => void) => {
      const h = (_e: unknown, c: NetworkGrantsChange): void => cb(c);
      ipcRenderer.on('network:grantsChanged', h);
      return () => ipcRenderer.removeListener('network:grantsChanged', h);
    }
  },
  docker: {
    /** A container workspace's Docker access: on/off, the in-container DOCKER_HOST when its proxy runs, and owned-object counts (null when the daemon can't be asked). */
    status: (
      workspaceId: string
    ): Promise<{ enabled: boolean; endpoint: string | null; owned: { containers: number; networks: number; volumes: number } | null }> =>
      ipcRenderer.invoke('docker:status', workspaceId)
  },
  aws: {
    /** AWS IAM Identity Center sign-in (never a token or credential). `refresh` checks the session with AWS. */
    status: (opts?: { refresh?: boolean }): Promise<AwsStatus> => ipcRenderer.invoke('aws:status', { refresh: opts?.refresh === true }),
    /** Start the device flow. Rejects with `not-configured: …` until the sign-in settings are set. */
    signInStart: (): Promise<AwsSignInStart> => ipcRenderer.invoke('aws:signInStart'),
    /** One poll step; await it, then call again after `intervalMs` while `pending`. */
    signInPoll: (): Promise<AwsSignInPoll> => ipcRenderer.invoke('aws:signInPoll'),
    signInCancel: (): Promise<void> => ipcRenderer.invoke('aws:signInCancel'),
    /** Forget the AWS sign-in on this computer. */
    signOut: (): Promise<void> => ipcRenderer.invoke('aws:signOut'),
    getSettings: (): Promise<AwsSettingsView> => ipcRenderer.invoke('aws:getSettings'),
    /** Validates and saves the sign-in fields; a new start URL or region signs out. */
    putSettings: (s: AwsSignInSettings): Promise<AwsSettingsView> => ipcRenderer.invoke('aws:putSettings', s),
    /** The role catalog with each role's workspace count. */
    listRoles: (): Promise<AwsRoleUsageView[]> => ipcRenderer.invoke('aws:listRoles'),
    /** Add a role, or edit the one named `previousName` (a rename follows into every workspace). Returns the catalog. */
    putRole: (role: AwsRoleView, previousName?: string | null): Promise<AwsRoleUsageView[]> =>
      ipcRenderer.invoke('aws:putRole', role, previousName ?? null),
    /** Refused while any workspace uses the role. Returns the catalog. */
    deleteRole: (name: string): Promise<AwsRoleUsageView[]> => ipcRenderer.invoke('aws:deleteRole', name),
    /** A container workspace's roles, in order; the first is the default profile. */
    setWorkspaceRoles: (workspaceId: string, roles: string[]): Promise<void> =>
      ipcRenderer.invoke('aws:setWorkspaceRoles', workspaceId, roles),
    workspaceRoles: (workspaceId: string): Promise<AwsWorkspaceRoleView[]> => ipcRenderer.invoke('aws:workspaceRoles', workspaceId),
    onChanged: (cb: (c: AwsChange) => void): (() => void) => {
      const h = (_e: unknown, c: AwsChange): void => cb(c);
      ipcRenderer.on('aws:changed', h);
      return () => ipcRenderer.removeListener('aws:changed', h);
    }
  },
  /** Short credential lifetimes an agent set with set_credential_lifetime (the app banner). */
  credentials: {
    lifetimeOverrides: (): Promise<CredentialLifetimeOverrides[]> => ipcRenderer.invoke('credentials:lifetimeOverrides'),
    /** Ends every short lifetime for the workspace now. */
    clearLifetimeOverride: (workspaceId: string): Promise<{ cleared: string[] }> => ipcRenderer.invoke('credentials:clearLifetimeOverride', workspaceId),
    onLifetimeOverrides: (cb: (all: CredentialLifetimeOverrides[]) => void): (() => void) => {
      const h = (_e: unknown, all: CredentialLifetimeOverrides[]): void => cb(all);
      ipcRenderer.on('credentials:lifetimeOverrides', h);
      return () => ipcRenderer.removeListener('credentials:lifetimeOverrides', h);
    }
  },
  github: {
    /**
     * A container workspace's permanent rules and request policy; null clears them. Temporary rows are kept. Applies at once.
     * `opened`: what the edit form loaded, so rules approved while it was open survive the save.
     */
    setWorkspaceAccess: (workspaceId: string, access: GithubAccess | null, opened?: GithubAccess | null): Promise<void> =>
      ipcRenderer.invoke('github:setWorkspaceAccess', workspaceId, access, opened),
    /** Live rules, policy and token counts; null when the workspace isn't a container. */
    workspaceAccess: (workspaceId: string): Promise<GithubWorkspaceAccessView | null> =>
      ipcRenderer.invoke('github:workspaceAccess', workspaceId),
    /** Agent access requests waiting for an answer. */
    accessRequests: (): Promise<GithubAccessRequestView[]> => ipcRenderer.invoke('github:accessRequests'),
    answerAccessRequest: (requestId: string, answer: GithubAccessAnswer): Promise<void> =>
      ipcRenderer.invoke('github:answerAccessRequest', requestId, answer),
    /** Removes a temporary row now and revokes its tokens. */
    revokeGrant: (workspaceId: string, grantId: string): Promise<void> => ipcRenderer.invoke('github:revokeGrant', workspaceId, grantId),
    /** The repositories the signed-in user can see that match `pattern`; names and visibility only. */
    ruleCoverage: (pattern: string): Promise<GithubRuleCoverage> => ipcRenderer.invoke('github:ruleCoverage', pattern),
    onAccessRequests: (cb: (pending: GithubAccessRequestView[]) => void): (() => void) => {
      const h = (_e: unknown, l: GithubAccessRequestView[]): void => cb(l);
      ipcRenderer.on('github:accessRequests', h);
      return () => ipcRenderer.removeListener('github:accessRequests', h);
    },
    /** Whether workspaces can get tokens now, and as which GitHub user. */
    readiness: (): Promise<GithubReadiness> => ipcRenderer.invoke('github:readiness'),
    /** Settings → Account → GitHub: the global token lifetime and agent maximum (minutes). */
    tokenLifetime: (): Promise<GithubTokenLifetimeView> => ipcRenderer.invoke('github:tokenLifetime'),
    /** Null clears it. Applies to tokens issued from now on. */
    setTokenLifetime: (value: GithubTokenLifetimeOverride | null): Promise<GithubTokenLifetimeView> => ipcRenderer.invoke('github:setTokenLifetime', value),
    /** A container workspace's override and what its tokens get now; null for other kinds. */
    workspaceTokenLifetime: (workspaceId: string): Promise<GithubTokenLifetimeView | null> =>
      ipcRenderer.invoke('github:workspaceTokenLifetime', workspaceId),
    /** Null clears the override (the global setting applies). */
    setWorkspaceTokenLifetime: (workspaceId: string, value: GithubTokenLifetimeOverride | null): Promise<void> =>
      ipcRenderer.invoke('github:setWorkspaceTokenLifetime', workspaceId, value),
    /** Whether a client secret is saved; never the secret. */
    clientSecretStatus: (): Promise<GithubClientSecretStatus> => ipcRenderer.invoke('github:clientSecretStatus'),
    /** Saves the GitHub App's client secret in the vault; outstanding workspace tokens are revoked. */
    setClientSecret: (secret: string): Promise<GithubClientSecretStatus> => ipcRenderer.invoke('github:setClientSecret', secret),
    clearClientSecret: (): Promise<GithubClientSecretStatus> => ipcRenderer.invoke('github:clearClientSecret'),
    onChanged: (cb: (c: GithubChange) => void): (() => void) => {
      const h = (_e: unknown, c: GithubChange): void => cb(c);
      ipcRenderer.on('github:changed', h);
      return () => ipcRenderer.removeListener('github:changed', h);
    }
  },
  store: {
    getSettings: (): Promise<StoreSettings> => ipcRenderer.invoke('store:getSettings'),
    /** Writes config.json (applies at the next start). Leaving a running managed
     *  store first copies the inbox back into inbox.db; the result's notice says
     *  when that was refused or failed. */
    setChoice: (choice: Exclude<StoreChoice, 'external'>): Promise<StoreSettings> => ipcRenderer.invoke('store:setChoice', choice),
    /** Postgres store status changes (starting, importing, down, ready). Returns an unsubscribe function. */
    onStatus: (cb: (s: StoreStatus) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, s: StoreStatus): void => cb(s);
      ipcRenderer.on('store:status', handler);
      return () => ipcRenderer.removeListener('store:status', handler);
    }
  },
  remote: {
    /** /whoami a host URL with the signed-in token; never returns the token. */
    probe: (url: string): Promise<RemoteProbe> => ipcRenderer.invoke('remote:probe', url),
    /** Probe, then write the bookmark under the host's workspace id. A bookmark at another URL needs `sameHostNewAddress`. */
    add: (url: string, opts?: RemoteAddOptions): Promise<RemoteProbe> => ipcRenderer.invoke('remote:add', url, opts),
    /** Rename the local bookmark; the host's name is unchanged. */
    rename: (id: string, name: string): Promise<void> => ipcRenderer.invoke('remote:rename', id, name),
    /** Broker sessions live on the host (any tier may watch them). */
    liveSessions: (id: string): Promise<RemoteLiveSession[]> => ipcRenderer.invoke('remote:liveSessions', id),
    /** Restart a host session under the same id: `--resume` of its host-known conversation, or `fresh`. */
    restartSession: (id: string, brokerSessionId: string, opts?: RemoteRestartOptions): Promise<RemoteRestartResult> =>
      ipcRenderer.invoke('remote:restartSession', id, brokerSessionId, opts),
    /** Last known drain state per remote workspace. */
    drainStates: (): Promise<Record<string, RemoteDrain>> => ipcRenderer.invoke('remote:drainStates'),
    /** A remote workspace pod started or finished restarting (D152). */
    onDrain: (cb: (u: { workspaceId: string; drain: RemoteDrain }) => void): (() => void) => {
      const h = (_e: IpcRendererEvent, u: { workspaceId: string; drain: RemoteDrain }) => cb(u);
      ipcRenderer.on('remote:drain', h);
      return () => ipcRenderer.removeListener('remote:drain', h);
    },
    /** App-wide sign-in and per-bookmark connection state (D169). */
    authState: (): Promise<RemoteAuthState> => ipcRenderer.invoke('remote:authState'),
    /** The whole state, on every change. */
    onAuth: (cb: (s: RemoteAuthState) => void): (() => void) => {
      const h = (_e: IpcRendererEvent, s: RemoteAuthState) => cb(s);
      ipcRenderer.on('remote:auth', h);
      return () => ipcRenderer.removeListener('remote:auth', h);
    },
    /** A remote host's automations, proposals, todos or notices changed (debounced 1 s per host and channel); refetch. */
    onChanged: (cb: (c: RemoteChange) => void): (() => void) => {
      const h = (_e: IpcRendererEvent, c: RemoteChange) => cb(c);
      ipcRenderer.on('remote:changed', h);
      return () => ipcRenderer.removeListener('remote:changed', h);
    }
  },
  remoteAutomations: {
    list: (): Promise<Federated<RemoteAutomation>> => ipcRenderer.invoke('remoteAutomations:list'),
    get: (origin: string, id: string): Promise<RemoteAutomationDetail | null> => ipcRenderer.invoke('remoteAutomations:get', origin, id),
    run: (origin: string, id: string, args: Record<string, unknown>, requestId: string): Promise<RemoteActionResult<{ runId: string; status: string }>> =>
      ipcRenderer.invoke('remoteAutomations:run', origin, id, args, requestId)
  },
  remoteInbox: {
    list: (filter?: { status?: TodoStatus | 'all' }): Promise<Federated<RemoteTodo>> => ipcRenderer.invoke('remoteInbox:list', filter),
    get: (origin: string, id: string): Promise<{ todo: RemoteTodo; events: TodoEvent[] } | null> => ipcRenderer.invoke('remoteInbox:get', origin, id),
    counts: (): Promise<RemoteCounts> => ipcRenderer.invoke('remoteInbox:counts'),
    create: (origin: string, input: { title: string; priority?: TodoPriority }, requestId: string): Promise<RemoteActionResult<{ id: string }>> =>
      ipcRenderer.invoke('remoteInbox:create', origin, input, requestId),
    update: (origin: string, id: string, patch: UpdateTodoPatch, requestId: string): Promise<RemoteActionResult<{ id: string; status: string }>> =>
      ipcRenderer.invoke('remoteInbox:update', origin, id, patch, requestId)
  },
  remoteProposals: {
    list: (): Promise<Federated<RemoteProposal>> => ipcRenderer.invoke('remoteProposals:list'),
    reject: (origin: string, id: string, note: string | null, requestId: string): Promise<RemoteActionResult<{ id: string; status: string }>> =>
      ipcRenderer.invoke('remoteProposals:reject', origin, id, note, requestId)
  },
  publish: {
    /** Withdraw a session from every host its workspace publishes to; it is never published again. */
    unpublish: (workspaceId: string, sessionId: string): Promise<UnpublishResult> =>
      ipcRenderer.invoke('publish:unpublish', workspaceId, sessionId),
    /** How many existing sessions "Also publish existing sessions" would add; `from` is epoch ms or 'all'. */
    backfillCount: (workspaceId: string, target: string, from: number | 'all'): Promise<BackfillCount> =>
      ipcRenderer.invoke('publish:backfillCount', workspaceId, target, from),
    /** Lowers the target's session-start floor (only ever earlier) and re-reads the history; never automatic. */
    backfill: (workspaceId: string, target: string, from: number | 'all'): Promise<BackfillResult> =>
      ipcRenderer.invoke('publish:backfill', workspaceId, target, from)
  },
  endpoints: {
    list: (): Promise<unknown[]> => ipcRenderer.invoke('endpoints:list'),
    save: (input: unknown): Promise<unknown> => ipcRenderer.invoke('endpoints:save', input),
    delete: (id: string): Promise<void> => ipcRenderer.invoke('endpoints:delete', id),
    /** State of a server fleet can control; null when the endpoint has no commands. */
    serverStatus: (id: string): Promise<unknown> => ipcRenderer.invoke('endpoints:serverStatus', id),
    /** Run the endpoint's start/stop command; resolves when it finishes. */
    serverRun: (id: string, action: 'start' | 'stop'): Promise<void> =>
      ipcRenderer.invoke('endpoints:serverRun', id, action),
    setApiKey: (id: string, value: string | null): Promise<void> =>
      ipcRenderer.invoke('endpoints:setApiKey', id, value),
    probe: (baseUrl: string, modelId: string, apiKey?: string | null): Promise<unknown> =>
      ipcRenderer.invoke('endpoints:probe', baseUrl, modelId, apiKey ?? null)
  },
  pty: {
    attach: (
      containerId: string,
      brokerSessionId: string,
      cols: number,
      rows: number,
      // claude session UUID to resume — spawns `claude --resume <uuid>` on
      // the first CREATE for this tab. Omitted for ordinary new sessions.
      resumeOf?: string,
      // The tab is visible; local workspaces spawn it ahead of hidden tabs.
      foreground?: boolean,
      // Remote: the attach follows a host restart, so a missing session fails instead of being CREATEd.
      afterRestart?: boolean,
      // A shell tab: a missing session is CREATEd as `$SHELL -l`, not claude.
      shell?: boolean
    ): Promise<string> =>
      ipcRenderer.invoke('pty:attach', containerId, brokerSessionId, cols, rows, resumeOf, foreground, afterRestart, shell),
    input: (sessionId: string, data: string, ts?: number) =>
      ipcRenderer.invoke('pty:input', sessionId, data, ts),
    /** Push a new terminal size to the PTY. Resolves the *outcome* — a resize
     *  can be dropped silently (unknown handle during the attach window, pty
     *  already exited), and the caller must not record a dropped size as
     *  delivered or claude stays pinned at a stale width (#268). */
    resize: (sessionId: string, cols: number, rows: number): Promise<PtyResizeResult> =>
      ipcRenderer.invoke('pty:resize', sessionId, cols, rows),
    detach: (sessionId: string) => ipcRenderer.invoke('pty:detach', sessionId),
    /** Terminate the session (kills claude). Returns true if a handle was live. */
    closeSession: (sessionId: string): Promise<boolean> =>
      ipcRenderer.invoke('pty:closeSession', sessionId),
    /** Terminate a session by (workspace, broker session id) — used by tab-close,
     *  which knows the stable broker session id but not the per-attach handle.
     *  Kills claude via the same broker CLOSE the refresh path uses; a remote tab only detaches. */
    closeSessionByBroker: (workspaceId: string, brokerSessionId: string): Promise<boolean> =>
      ipcRenderer.invoke('pty:closeSessionByBroker', workspaceId, brokerSessionId),
    /** Remote only: CLOSE the host session behind a tab (tab-close merely detaches there). */
    endSessionByBroker: (workspaceId: string, brokerSessionId: string): Promise<boolean> =>
      ipcRenderer.invoke('pty:endSessionByBroker', workspaceId, brokerSessionId),
    onData: (sessionId: string, cb: (chunk: Uint8Array, ts?: number) => void) => {
      const channel = `pty:data:${sessionId}`;
      const handler = (_e: IpcRendererEvent, chunk: Buffer, ts?: number) => cb(new Uint8Array(chunk), ts);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    },
    onEnd: (sessionId: string, cb: (info: PtyEndInfo) => void) => {
      const channel = `pty:end:${sessionId}`;
      const handler = (_e: IpcRendererEvent, info?: PtyEndInfo) => cb(info ?? {});
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    }
  },
  /** Terminal `[image]` links: read the file through the workspace's backend; the URL opens in a browser tab. */
  imageLinks: {
    open: (workspaceId: string, path: string): Promise<{ url: string }> => ipcRenderer.invoke('images:open', workspaceId, path)
  },
  /** In-app browser tabs (D229): a sandboxed view main lays over the tab's placeholder. */
  browser: {
    /** Create (or, with a known `tabId`, re-bind) a browser tab; rejects with a user-facing message. */
    open: (workspaceId: string, url?: string, tabId?: string): Promise<{ tabId: string }> =>
      ipcRenderer.invoke('browser:open', workspaceId, url, tabId),
    navigate: (tabId: string, url: string): Promise<void> => ipcRenderer.invoke('browser:navigate', tabId, url),
    back: (tabId: string): Promise<void> => ipcRenderer.invoke('browser:back', tabId),
    forward: (tabId: string): Promise<void> => ipcRenderer.invoke('browser:forward', tabId),
    reload: (tabId: string): Promise<void> => ipcRenderer.invoke('browser:reload', tabId),
    devtools: (tabId: string): Promise<void> => ipcRenderer.invoke('browser:devtools', tabId),
    /** Placeholder rect in CSS px; null hides the view (tab hidden, overlay open, pane unmounted). */
    setBounds: (tabId: string, rect: BrowserBounds | null): Promise<void> => ipcRenderer.invoke('browser:setBounds', tabId, rect),
    close: (tabId: string): Promise<void> => ipcRenderer.invoke('browser:close', tabId),
    onState: (cb: (tabId: string, state: BrowserTabState) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, tabId: string, state: BrowserTabState): void => cb(tabId, state);
      ipcRenderer.on('browser:state', handler);
      return () => ipcRenderer.removeListener('browser:state', handler);
    },
    /** A page called window.open / followed a target=_blank link. */
    onOpenRequest: (cb: (req: BrowserOpenRequest) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, req: BrowserOpenRequest): void => cb(req);
      ipcRenderer.on('browser:openRequest', handler);
      return () => ipcRenderer.removeListener('browser:openRequest', handler);
    },
    /** A blocked download and similar one-line notices. */
    onNotice: (cb: (n: { workspaceId: string; message: string }) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, n: { workspaceId: string; message: string }): void => cb(n);
      ipcRenderer.on('browser:notice', handler);
      return () => ipcRenderer.removeListener('browser:notice', handler);
    }
  },
  ports: {
    /** Subscribe to preview popup cues. Returns an unsubscribe function. */
    onDetected: (cb: (p: PortDetected) => void): (() => void) => {
      const channel = 'ports:detected';
      const handler = (_e: IpcRendererEvent, payload: PortDetected): void => cb(payload);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    },
    /** Open a preview. Container ports default to a browser tab: the reply carries
     *  `tabUrl` for the renderer to open. `target: 'external'` (and local ports) use the
     *  system browser. `hostPort` null and no `tabUrl` when nothing answers on the port
     *  anymore. `via` is recorded for exposure tracking. */
    open: (
      workspaceId: string,
      containerPort: number,
      via: PortOpenVia = 'rail',
      opts?: { target?: 'tab' | 'external' }
    ): Promise<{ hostPort: number | null; tabUrl?: string }> =>
      ipcRenderer.invoke('ports:open', workspaceId, containerPort, via, opts),
    /** The user closed a preview popup with ✕. */
    dismiss: (workspaceId: string, port: number): Promise<void> =>
      ipcRenderer.invoke('ports:dismiss', workspaceId, port),
    /** Subscribe to per-workspace Serving snapshots (full replace per event;
     *  an empty array clears the workspace). Returns an unsubscribe fn. */
    onChanged: (cb: (workspaceId: string, ports: ServingPort[]) => void): (() => void) => {
      const channel = 'ports:changed';
      const handler = (
        _e: IpcRendererEvent,
        payload: { workspaceId: string; ports: ServingPort[] }
      ): void => cb(payload.workspaceId, payload.ports);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    },
    /** Current Serving snapshots for all running workspaces (mount seed). */
    list: (): Promise<Array<{ workspaceId: string; ports: ServingPort[] }>> =>
      ipcRenderer.invoke('ports:list'),
    /** Kill the process behind a serving port (broker resolves the pid at
     *  kill time). The row clears via the next poll's ports:changed. */
    kill: (workspaceId: string, port: number): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke('ports:kill', workspaceId, port)
  },
  // Newer-claude cue for wsl-launcher workspaces (#336).
  claudeUpdate: {
    /** Subscribe to "a newer in-distro claude exists" cues (start-time check).
     *  Returns an unsubscribe function. */
    onAvailable: (
      cb: (update: {
        workspaceId: string;
        distro: string;
        pinned: { path: string; version: string | null };
        best: { path: string; version: string };
      }) => void
    ): (() => void) => {
      const channel = 'local:claude-update-available';
      const handler = (
        _e: IpcRendererEvent,
        payload: {
          workspaceId: string;
          distro: string;
          pinned: { path: string; version: string | null };
          best: { path: string; version: string };
        }
      ): void => cb(payload);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    },
    /** Persist a toast decision: adopt repins launcher.claudePath (new
     *  sessions only), ignore suppresses re-offers up to that version. */
    decide: (
      workspaceId: string,
      decision: { action: 'adopt'; path: string } | { action: 'ignore'; version: string }
    ): Promise<void> => ipcRenderer.invoke('local:claude-update-decision', workspaceId, decision)
  },
  // Durable transcript mirror (#10). The renderer addresses sessions by their
  // broker session id; the main process resolves that to the claude session
  // id (the mirror filename) internally.
  mirror: {
    /** Set the per-session mirror override before attaching this tab. */
    setOverride: (workspaceId: string, brokerSessionId: string, setting: 'on' | 'off') =>
      ipcRenderer.invoke('mirror:setOverride', workspaceId, brokerSessionId, setting),
    /** Whether this tab has a mirror file on disk (false if no mapping yet). */
    hasForBrokerSession: (workspaceId: string, brokerSessionId: string): Promise<boolean> =>
      ipcRenderer.invoke('transcript:hasForBrokerSession', workspaceId, brokerSessionId),
    /** Delete this tab's mirror file (no-op if none). */
    deleteForBrokerSession: (workspaceId: string, brokerSessionId: string): Promise<void> =>
      ipcRenderer.invoke('transcript:deleteForBrokerSession', workspaceId, brokerSessionId),
    /** Claude session ids that have a mirror file (sessions-table cleanup). */
    list: (workspaceId: string): Promise<string[]> =>
      ipcRenderer.invoke('transcript:list', workspaceId)
  },
  observability: {
    /**
     * Pull rows from the JSONL→SQLite cache for one session, in id order,
     * after `sinceEventId`. Renderer polls this for catch-up; a live-push
     * channel arrives with the cost-rollup work in step 2 / observability
     * UI in step 3.
     */
    eventsForSession: (
      sessionId: string,
      sinceEventId = 0,
      limit = 500
    ): Promise<ObservabilityEventRow[]> =>
      ipcRenderer.invoke('observability:eventsForSession', sessionId, sinceEventId, limit),
    summaryForWorkspace: (
      workspaceId: string
    ): Promise<WorkspaceObservabilitySummary | null> =>
      ipcRenderer.invoke('observability:summaryForWorkspace', workspaceId),
    /** Cost per owner of a remote workspace (`history:owners`); null for a local workspace or an unavailable host. */
    ownerCosts: (workspaceId: string): Promise<OwnerCostRow[] | null> =>
      ipcRenderer.invoke('observability:ownerCosts', workspaceId),
    /**
     * Per-tab variant — looks up the claude session UUID mapped to
     * `brokerSessionId` and returns that session's summary. Falls back
     * to the workspace summary when no mapping is known yet, so the
     * caller always gets something usable.
     */
    summaryForBrokerSession: (
      workspaceId: string,
      brokerSessionId: string
    ): Promise<WorkspaceObservabilitySummary | null> =>
      ipcRenderer.invoke(
        'observability:summaryForBrokerSession',
        workspaceId,
        brokerSessionId
      ),
    /**
     * Resume-grade tab→conversation resolution: the claude session UUID this
     * tab may `--resume`, or null when the mapping isn't verified (learned
     * deterministically at spawn, #195). Distinct from the summary lookup
     * above, which may serve legacy guessed mappings for display purposes.
     */
    resolveResumeTarget: (
      workspaceId: string,
      brokerSessionId: string
    ): Promise<string | null> =>
      ipcRenderer.invoke('sessions:resolveResumeTarget', workspaceId, brokerSessionId),
    /**
     * Per-session USD + token totals. The summary endpoint already carries
     * `usd` for the active session, so the right-rail pane doesn't need
     * this call; it's here for the sessions table (#3) and future per-
     * session detail views.
     */
    getCost: (sessionId: string): Promise<ObservabilityCost> =>
      ipcRenderer.invoke('observability:getCost', sessionId),
    /** USD + token totals aggregated across all sessions in a workspace. */
    getCostForWorkspace: (workspaceId: string): Promise<ObservabilityCost> =>
      ipcRenderer.invoke('observability:getCostForWorkspace', workspaceId),
    /**
     * Subscribe to live summary pushes. Main fires one push per ingest batch
     * (one JSONL flush ≈ one push) with the freshly computed summary for the
     * affected workspace. Returns an unsubscribe; callers in App.tsx
     * distribute the result into the shared summaries map.
     */
    onSummary: (
      cb: (workspaceId: string, summary: WorkspaceObservabilitySummary | null) => void
    ): (() => void) => {
      const channel = 'observability:summary';
      const handler = (
        _e: IpcRendererEvent,
        payload: { workspaceId: string; summary: WorkspaceObservabilitySummary | null }
      ): void => cb(payload.workspaceId, payload.summary);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    },
    /**
     * Subscribe to live "needs input" pushes. Main fires one per change with the
     * full set of claude session UUIDs in that workspace currently blocked on an
     * AskUserQuestion prompt. Returns an unsubscribe.
     */
    onInputWait: (
      cb: (workspaceId: string, waitingSessionIds: string[]) => void
    ): (() => void) => {
      const channel = 'inputwait:update';
      const handler = (
        _e: IpcRendererEvent,
        payload: { workspaceId: string; waitingSessionIds: string[] }
      ): void => cb(payload.workspaceId, payload.waitingSessionIds);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    },
    /**
     * Subscribe to authoritative peer-status pushes (#286): a flat list of
     * `{ claudeSessionId, status }` from claude's `~/.claude/sessions/<pid>.json`
     * files. The renderer merges this over the title glyph. Returns an unsubscribe.
     */
    onSessionStatus: (
      cb: (statuses: Array<{ claudeSessionId: string; status: 'busy' | 'idle' | 'waiting'; waitingFor?: string }>) => void
    ): (() => void) => {
      const channel = 'sessionstatus:update';
      const handler = (
        _e: IpcRendererEvent,
        payload: { statuses: Array<{ claudeSessionId: string; status: 'busy' | 'idle' | 'waiting'; waitingFor?: string }> }
      ): void => cb(payload.statuses);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    }
  },
  /** Pop-out windows (D234, D235): main owns which window shows each tab. */
  windows: {
    /** No `at`: open the tab in a new window. With `at` (a drag release): main hit-tests every window's tab strip. */
    popOut: (tab: TabRef, at?: ScreenPoint): Promise<void> => ipcRenderer.invoke('windows:popOut', tab, at),
    returnTab: (tab: TabRef): Promise<void> => ipcRenderer.invoke('windows:returnTab', tab),
    /** `windowId`: a popout of the same workspace, its own included, or the main window. */
    moveTab: (tab: TabRef, windowId: number): Promise<void> => ipcRenderer.invoke('windows:moveTab', tab, windowId),
    focus: (windowId: number): Promise<void> => ipcRenderer.invoke('windows:focus', windowId),
    list: (): Promise<WindowsState> => ipcRenderer.invoke('windows:list'),
    /** Synchronous placement snapshot for a renderer's first render. */
    initial: (): WindowsState => ipcRenderer.sendSync('windows:initial'),
    /** Fire-and-forget: this window's tab-strip rect in CSS px, for drop hit-testing; null when none is showing. */
    reportStrip: (rect: WindowRect | null): void => ipcRenderer.send('windows:reportStrip', rect),
    onChanged: (cb: (state: WindowsState) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, state: WindowsState): void => cb(state);
      ipcRenderer.on('windows:changed', handler);
      return () => ipcRenderer.removeListener('windows:changed', handler);
    }
  },
  tabs: {
    /** Fire-and-forget: the side rail's open tabs + status, for the list_tabs MCP tool. */
    report: (payload: {
      selectedWorkspaceId: string | null;
      workspaces: Array<{
        workspaceId: string;
        tabs: Array<{ tabId: string; claudeSessionId: string | null; status: 'waiting' | 'busy' | 'idle'; active: boolean }>;
      }>;
    }): void => ipcRenderer.send('tabs:report', payload)
  },
  perf: {
    status: (): Promise<PerfStatusPayload> => ipcRenderer.invoke('perf:status'),
    /** Fire-and-forget latency sample batch (perf Phase 2). */
    samples: (payload: {
      sessionId: string;
      samples: Array<{ kind: 'output_hop' | 'echo_rtt'; durMs: number }>;
    }): void => ipcRenderer.send('perf:samples', payload),
    /** Subscribe to recording-state pushes. Returns an unsubscribe fn. */
    onState: (cb: (recording: boolean) => void): (() => void) => {
      const handler = (_e: IpcRendererEvent, recording: boolean): void => cb(recording);
      ipcRenderer.on('perf:state', handler);
      return () => ipcRenderer.removeListener('perf:state', handler);
    }
  }
};

contextBridge.exposeInMainWorld('api', api);

export type FleetApi = typeof api;
