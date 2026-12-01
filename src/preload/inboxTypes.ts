// Inbox types shared by main (type-only import) and the renderer (via preload).
// Pure declarations — no runtime code — so either side can import them.
import type { CaptureSettings } from './captureSettings.js';

export type TodoStatus = 'open' | 'done' | 'dismissed';
export type TodoPriority = 'low' | 'normal' | 'high' | 'urgent';
export type SourceKind = 'user' | 'workspace' | 'automation';

/** Who an item (or an event) came from. `id` is null for the user. */
export interface TodoSource {
  kind: SourceKind;
  id: string | null;
}

export interface Todo {
  id: string;
  title: string;
  body: string | null;
  status: TodoStatus;
  priority: TodoPriority;
  source: TodoSource;
  sourceRunId: string | null;
  viaWorkspace: string | null;
  dedupeKey: string | null;
  seenCount: number;
  recurred: boolean;
  workspaceId: string | null;
  sessionId: string | null;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  firstSeenAt: number;
  lastSeenAt: number;
  closedAt: number | null;
}

export type TodoEventKind =
  | 'created'
  | 'seen'
  | 'reopened'
  | 'status'
  | 'priority'
  | 'tag_add'
  | 'tag_remove'
  | 'body_append'
  | 'title';

export interface TodoEvent {
  id: number;
  todoId: string;
  ts: number;
  kind: TodoEventKind;
  actor: TodoSource;
  runId: string | null;
  detail: Record<string, unknown> | null;
}

export interface PostTodoInput {
  title: string;
  body?: string;
  priority?: TodoPriority;
  key?: string;
  tags?: string[];
  workspaceLink?: string;
  sessionLink?: string;
  /** Host-set only (never from the wire): automation attribution (#407 Phase 3). */
  viaWorkspace?: string;
  sourceRunId?: string;
}

export interface UpdateTodoPatch {
  status?: TodoStatus;
  priority?: TodoPriority;
  title?: string;
  tagsAdd?: string[];
  tagsRemove?: string[];
  bodyAppend?: string;
}

export interface TodoFilter {
  /** Default 'open'. */
  status?: TodoStatus | 'all';
  /** Every tag listed must be present. */
  tags?: string[];
  /** Restrict to what one workspace may see (own-sourced, linked, or via). */
  visibleTo?: string;
  /** Default 200, max 500. */
  limit?: number;
}

export interface InboxCounts {
  open: number;
  urgent: number;
  high: number;
  /** Pending automation proposals (#407 Phase 5). */
  approvals?: number;
}

/** Host-private per-workspace inbox permissions (workspace manifest `inbox`). */
export interface InboxConfig {
  /** Default true. */
  canPost?: boolean;
  /** Default 60. */
  maxPostsPerHour?: number;
  /** Default false. */
  canReadAll?: boolean;
  /** Phase 5: auto-apply this workspace's low-risk automation edits. Container workspaces only. Default false. */
  trusted?: boolean;
  /** Let automations list this workspace's skills (list_workspace_skills). Default true. */
  exposeSkills?: boolean;
}

// --- Notifications (#407 Phase 2) -------------------------------------------

/** Rule / default level: all · high and up · urgent only · off. */
export type NotifyLevel = 'all' | 'high' | 'urgent' | 'off';
export type NotificationKind = 'post' | 'todo' | 'input-wait' | 'post-rejected' | 'digest' | 'test' | 'run-failed' | 'proposal' | 'capture-settings' | 'signed-out';
export type RuleScopeKind = 'key' | 'source' | 'tag' | 'global';
export type DowntimeBypass = 'none' | 'urgent' | 'urgent+input';

export interface NotificationRow {
  id: string;
  ts: number;
  kind: NotificationKind;
  title: string;
  body: string | null;
  priority: TodoPriority;
  source: TodoSource;
  todoId: string | null;
  workspaceId: string | null;
  dedupeKey: string | null;
  tags: string[];
  delivered: boolean;
  /** 'rule:<id>' | 'default-level' | 'pause' | 'downtime:<id>' when held. */
  heldReason: string | null;
  channel: 'os' | 'in-app' | null;
  clearedAt: number | null;
}

export interface NotifyRule {
  id: string;
  scopeKind: RuleScopeKind;
  /** key: `<sourceKind>:<sourceId>:<key>` · source: `user` | `workspace:<id>` | `automation:<id>` · tag: the tag · global: '' */
  scopeValue: string;
  level: NotifyLevel;
  snoozeUntil: number | null;
}

export interface Downtime {
  id: string;
  name: string;
  enabled: boolean;
  /** 0 = Monday … 6 = Sunday. */
  days: number[];
  /** Minutes after local midnight. end ≤ start wraps past midnight. */
  startMin: number;
  endMin: number;
  bypass: DowntimeBypass;
}

export interface PauseState {
  /** Epoch ms; null = until resumed. */
  until: number | null;
  letUrgent: boolean;
  setAt: number;
}

export interface QuietState {
  pause: PauseState | null;
  activeDowntime: Downtime | null;
  nextDowntime: { downtime: Downtime; startsAt: number } | null;
  /** Notifications held since the current quiet period began (0 when not quiet). */
  heldSinceQuiet: number;
}

export interface RuleScope {
  scopeKind: RuleScopeKind;
  scopeValue: string;
  label: string;
}

export interface EffectiveRule {
  level: NotifyLevel;
  snoozeUntil: number | null;
  ruleId: string | null;
  scopeKind: RuleScopeKind;
}

export interface NotifySettings {
  defaultLevel: NotifyLevel;
  pause: PauseState | null;
  downtimes: Downtime[];
  rules: NotifyRule[];
}

// --- Automations (#407 Phase 3) ---------------------------------------------

export type ParamType = 'string' | 'number' | 'boolean' | 'enum';
export type ParamValue = string | number | boolean;

export interface ParamDef {
  name: string;
  type: ParamType;
  required?: boolean;
  default?: ParamValue;
  /** enum only */
  values?: string[];
  description?: string;
}

export interface ScheduleTrigger {
  schedule: { cron: string; tz?: string; args?: Record<string, ParamValue> };
}
export interface ManualTrigger {
  /** allowFrom: workspace ids (or names, resolved at save) that may run it over MCP. */
  manual: { allowFrom?: string[] };
}
export type EventName = 'session.idle' | 'todo.created' | 'workspace.started';
export interface EventTrigger {
  /** Fire when something happens in the fleet (#407 Phase 4). workspace/tag narrow it; debounce coalesces bursts. */
  event: { on: EventName; workspace?: string; tag?: string; debounce?: string };
}
export type TriggerDef = ScheduleTrigger | ManualTrigger | EventTrigger;

export interface PromptStepDef {
  id: string;
  prompt: {
    /** Workspace id (names are resolved to ids at save). */
    workspace: string;
    /** live: inject into the open session · fresh: a new headless `claude -p` session (#407 Phase 4). */
    mode: 'live' | 'fresh';
    message: string;
    wait?: boolean;
    ensureRunning?: boolean;
    timeout?: string;
    /** fresh only: extra tools the unattended session may use (the inbox tools are always allowed). */
    allowedTools?: string[];
  };
}
/** Where a script step runs (#407 Phase 7): the automations workspace's container (default), host, or another container workspace (id). */
export type ScriptShell = 'bash' | 'sh' | 'zsh' | 'pwsh' | 'powershell' | `wsl:${string}`;
/** A shell this computer can run host steps with (#407). */
export interface HostShell { id: ScriptShell; label: string; isDefault?: boolean }
export interface ScriptStepDef {
  id: string;
  script: {
    /** The script text. Args reach it only through env (ARG_<NAME>, FLEET_ARGS), never by interpolation. Absent on a remote host's path/loadout step. */
    run?: string;
    /** Remote host only: an image-baked executable under /opt/ (D178). */
    path?: string;
    /** Remote host only: `<id>@<version>` of a pinned loadout; `file` is inside it (D178). */
    loadout?: string;
    file?: string;
    /** Omitted = the automations workspace; 'host' = this computer (needs shell); else a container workspace id. */
    runIn?: string;
    /** Host only. */
    shell?: ScriptShell;
    /** Vault keys injected as env into this process only (the executing workspace's vault; the automations workspace's for host steps). */
    secrets?: string[];
    ensureRunning?: boolean;
    timeout?: string;
  };
}
export type StepDef = PromptStepDef | ScriptStepDef;

export interface AutomationDef {
  name: string;
  description?: string;
  tags?: string[];
  triggers: TriggerDef[];
  concurrency?: 'skip' | 'queue';
  timeout?: string;
  params?: ParamDef[];
  /** Runs may set their own next fire (#437), never sooner than `min` after the run ends. */
  reschedule?: { min: string };
  steps: StepDef[];
}

export type RunStatus =
  | 'queued' | 'running' | 'succeeded' | 'nothing-to-do' | 'failed' | 'timed-out' | 'skipped' | 'cancelled' | 'interrupted';
export type RunTriggerKind = 'schedule' | 'manual' | 'catch-up' | 'event' | 'rescheduled';

export interface StepRunRow {
  id: number;
  runId: string;
  stepId: string;
  kind: 'prompt' | 'script';
  status: RunStatus;
  workspaceId: string | null;
  brokerSessionId: string | null;
  startedAt: number;
  endedAt: number | null;
  error: string | null;
  detail: Record<string, unknown> | null;
}

export interface RunRow {
  id: string;
  automationId: string;
  version: number;
  trigger: {
    kind: RunTriggerKind; by?: TodoSource; cron?: string; event?: { on: EventName; workspaceId?: string; todoId?: string; todoTitle?: string; count: number };
    /** The run this one re-runs after a host restart (D150). */
    retryOf?: string;
  };
  args: Record<string, ParamValue>;
  status: RunStatus;
  startedAt: number;
  endedAt: number | null;
  error: string | null;
  steps: StepRunRow[];
  /** A next fire this run requested (#437): `appliedAt` is null when the run's outcome discarded it. */
  reschedule?: { requestedAt: number; appliedAt: number | null; clamped: boolean; by: string; reason?: string };
}

export interface Automation {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  version: number;
  definition: AutomationDef;
  tags: string[];
  createdBy: TodoSource;
  createdAt: number;
  updatedAt: number;
  lastScheduledAt: number | null;
  nextFireAt: number | null;
  /** The next fire was chosen by this run (#437), not the cron. */
  nextSetByRun: string | null;
  lastRun: RunRow | null;
  weekStats: { runs: number; nothingToDo: number; failed: number };
  /** One plain-language line per trigger ("every 30 min · 08–18 · weekdays", "by hand"). */
  triggerSummaries: string[];
  /** Installed from a loadout (#407 Phase 8). `edited` = changed since install, so updates keep your version. */
  origin: { loadoutId: string; version: string | null; workspaceId: string; edited: boolean } | null;
}

// --- Proposals (#407 Phase 5) ------------------------------------------------

export type ProposalKind = 'new' | 'change' | 'batch' | 'capture-settings';
export type ProposalStatus = 'pending' | 'approved' | 'partial' | 'rejected' | 'superseded' | 'auto-approved';
export type ItemDecision = 'pending' | 'accepted' | 'declined' | 'auto-applied' | 'reverted';

export interface ProposalItem {
  automationId: string | null;
  name: string;
  baseVersion: number | null;
  before: AutomationDef | null;
  after: AutomationDef;
  /** Low-risk changes a trusted workspace may auto-apply. */
  lowRisk: boolean;
  /** Why it needs you ("adds a fresh session in ops-oncall", …). Empty when low-risk. */
  reasons: string[];
  /** What it will be able to do, for the card ("prompts ops-oncall (fresh)", "runs every 15 min"…). */
  flags: string[];
  decision: ItemDecision;
}

/** A workspace's proposed knowledge-capture settings change (#483 §5a). Full
 *  before/after snapshots; approval applies only the fields that differ onto
 *  the then-current settings. */
export interface CaptureSettingsChange {
  workspaceId: string;
  before: CaptureSettings;
  after: CaptureSettings;
  /** "field: before → after" lines (describeCaptureChange). */
  changes: string[];
  /** Why it needs approval (classifyNeedsApproval). */
  reasons: string[];
}

export interface Proposal {
  id: string;
  kind: ProposalKind;
  proposer: TodoSource;
  rationale: string | null;
  status: ProposalStatus;
  items: ProposalItem[];
  note: string | null;
  createdAt: number;
  decidedAt: number | null;
  /** kind 'capture-settings' only (its `items` is empty). */
  captureSettings?: CaptureSettingsChange;
}

// --- Loadout automations (#407 Phase 8) --------------------------------------
export interface LoadoutAutomationPreview {
  folder: string;
  name: string;
  status: 'new' | 'update' | 'unchanged' | 'kept-edited' | 'invalid';
  defaultOn: boolean;
  blocked: string | null;
  hostStep: boolean;
  missingSecrets: string[];
  flags: string[];
  errors: string[];
}
