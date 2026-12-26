// Agent GitHub access requests: when a container workspace's git/gh helper or
// the request_github_access tool needs a repository its access doesn't cover,
// ask the user in the app and wait for the answer. One pending request per
// (workspace, repo); a denial is remembered for DENY_MEMORY_MS. An approval
// adds a temporary grant (manifest `githubGrants`) or, for Forever, a pattern.

import { randomUUID } from 'node:crypto';
import {
  GITHUB_ACCESS_LEVELS,
  GITHUB_GRANT_DURATIONS,
  MAX_GITHUB_RULES,
  effectiveLevel,
  githubLevelRank,
  matchRule,
  needsVisibility,
  parseGithubRepo,
  toggleExcluded,
  visibilityMismatch,
  type GithubAccess,
  type GithubAccessAnswer,
  type GithubAccessLevel,
  type GithubAccessRequestView,
  type GithubGrantDuration,
  type GithubRule,
  type GithubToggles,
  type RepoVisibility
} from '../../preload/githubTokenTypes.js';

export const ASK_TIMEOUT_MS = 5 * 60_000;
export const DENY_MEMORY_MS = 10 * 60_000;
/** Distinct repos one workspace may have waiting at once; more are refused so an agent can't flood the popup. */
export const MAX_PENDING_PER_WORKSPACE = 3;
const MAX_REASON_CHARS = 300;
const MAX_OP_CHARS = 80;
/** setTimeout's ceiling; a longer grant is re-armed when it fires. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export const MSG_NOT_CONTAINER = 'claude-fleet: GitHub access is only available in container workspaces.';
export const msgDenied = (repo: string): string => `claude-fleet: you denied access to ${repo}.`;
export const msgNoAnswer = (repo: string): string => `claude-fleet: no answer in the app for ${repo} within 5 min.`;
export const msgPolicyDeny = (repo: string): string =>
  `claude-fleet: ${repo} isn't in this workspace's GitHub access, and this workspace doesn't ask for more. Add it under Edit workspace → GitHub access.`;
export const msgTooManyPending = (repo: string): string =>
  `claude-fleet: not asking for ${repo}: this workspace already has ${MAX_PENDING_PER_WORKSPACE} GitHub access requests waiting in the app.`;
export const msgAsking = (repo: string): string => `claude-fleet: ${repo} isn't in this workspace's access. Asking you in the app… (waits up to 5 min)`;
/** A rule matched the name but its toggles leave this visibility out. */
export const msgVisibility = (repo: string, vis: RepoVisibility, rule: GithubToggles & { pattern: string }): string =>
  `claude-fleet: ${repo} is ${vis}, and this workspace's ${rule.pattern} rule allows ${rule.public ? 'public' : 'private and internal'} repos only.`;

export interface AccessRequestWorkspace {
  id: string;
  kind: string;
  name: string;
  githubAccess?: GithubAccess;
}

/** Audit record; never carries a token. */
export interface AccessAuditEntry {
  workspaceId: string;
  repo: string;
  outcome: 'requested' | 'joined' | 'approved' | 'denied' | 'timed-out' | 'refused' | 'expired' | 'revoked';
  level?: GithubAccessLevel;
  duration?: GithubGrantDuration;
  /** What the approval or grant covers: the repo or `owner/*`. */
  pattern?: string;
  /** The rule's toggles, e.g. `public`, `private`, `public+private`. */
  toggles?: string;
  /** The repository's visibility as checked, when it was. */
  visibility?: RepoVisibility;
  op?: string;
  reason?: string;
  login?: string;
  expiresAt?: number;
  by?: 'user' | 'policy' | 'timer';
  code?: string;
}

export interface AccessRequestDeps {
  readWorkspace: (id: string) => Promise<AccessRequestWorkspace | null>;
  listWorkspaces: () => Promise<AccessRequestWorkspace[]>;
  /** Read-modify-write of `githubAccess` under the manifest lock; null when the workspace is gone. */
  updateWorkspace: (id: string, fn: (w: AccessRequestWorkspace) => GithubAccess | undefined) => Promise<AccessRequestWorkspace | null>;
  /** The repository's visibility (cached); throws when GitHub won't say. */
  visibility?: (repo: string) => Promise<RepoVisibility>;
  /** The signed-in GitHub login, for the audit. */
  login: () => Promise<string | null>;
  tabName?: (workspaceId: string, session: string) => Promise<string | null>;
  /** Rules changed: revoke tokens no longer covered, tell the renderer. */
  accessChanged: (workspaceId: string) => void;
  onPendingChanged: (pending: GithubAccessRequestView[]) => void;
  /** A new request opened (not a join): the OS notification. */
  onNewRequest?: (req: GithubAccessRequestView) => void;
  log: (e: AccessAuditEntry) => void;
  now?: () => number;
  newId?: () => string;
  setTimer?: (fn: () => void, ms: number) => () => void;
}

export interface AskParams {
  repo?: unknown;
  level?: unknown;
  op?: unknown;
  reason?: unknown;
  session?: unknown;
}

export type AskResult = { granted: true; level: GithubAccessLevel; expiresAt: number | null } | { granted: false; message: string };

interface Pending {
  view: GithubAccessRequestView;
  waiters: Array<(r: AskResult) => void>;
  cancelTimer: () => void;
  /** An answer is being written; the timeout and a second answer wait for it. */
  answering: boolean;
}

/** Masks anything shaped like a GitHub token (classic `gh?_…` and fine-grained `github_pat_…`). */
export const maskGithubTokens = (s: string): string => s.replace(/\b(?:gh[a-z]_|github_pat_)\w+/gi, 'gh?_…');
const clip = (v: unknown, n: number): string | null => {
  if (typeof v !== 'string') return null;
  const s = maskGithubTokens(v.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim()).slice(0, n);
  return s || null;
};
const keyOf = (ws: string, repo: string): string => `${ws}\n${repo}`;
const isLevel = (v: unknown): v is GithubAccessLevel => typeof v === 'string' && (GITHUB_ACCESS_LEVELS as readonly string[]).includes(v);
export const togglesLabel = (t: GithubToggles): string => [t.public && 'public', t.private && 'private'].filter(Boolean).join('+');

/** Rules without the temporary row `id`; undefined when nothing is left and the policy is the default. */
function withoutRule(a: GithubAccess | undefined, id: string): GithubAccess | undefined {
  if (!a) return undefined;
  const rules = a.rules.filter((r) => r.id !== id);
  return rules.length === 0 && !a.requests ? undefined : { ...a, rules };
}

export class GithubAccessRequests {
  private readonly waiting = new Map<string, Pending>();
  private readonly denied = new Map<string, number>();
  private readonly grantTimers = new Map<string, () => void>();
  private readonly now: () => number;
  private readonly newId: () => string;
  private readonly setTimer: (fn: () => void, ms: number) => () => void;

  constructor(private readonly deps: AccessRequestDeps) {
    this.now = deps.now ?? Date.now;
    this.newId = deps.newId ?? randomUUID;
    this.setTimer =
      deps.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return () => clearTimeout(t);
      });
  }

  pending(): GithubAccessRequestView[] {
    return [...this.waiting.values()].map((p) => ({ ...p.view, ownerScope: { ...p.view.ownerScope } }));
  }

  recentlyDenied(workspaceId: string, repo: string): boolean {
    const r = parseGithubRepo(repo);
    if (!r) return false;
    const k = keyOf(workspaceId, r);
    const until = this.denied.get(k);
    if (until === undefined) return false;
    if (until > this.now()) return true;
    this.denied.delete(k);
    return false;
  }

  /** Resolves when the workspace covers `repo` at `level`, the user answers, or ASK_TIMEOUT_MS passes. */
  async ask(callerId: string, params: AskParams): Promise<AskResult> {
    const ws = await this.deps.readWorkspace(callerId);
    if (!ws || ws.kind !== 'container') return { granted: false, message: MSG_NOT_CONTAINER };
    const repo = parseGithubRepo(params.repo);
    if (!repo) return { granted: false, message: `claude-fleet: not an owner/repo: ${clip(String(params.repo ?? ''), 120) ?? ''}` };
    const level: GithubAccessLevel = isLevel(params.level) ? params.level : 'read';
    const op = clip(params.op, MAX_OP_CHARS) ?? 'request';
    const reason = clip(params.reason, MAX_REASON_CHARS);
    const now = this.now();
    const access = ws.githubAccess;
    const policy = access?.requests ?? 'ask';
    const lookup = (): Promise<RepoVisibility | null> => (this.deps.visibility ? this.deps.visibility(repo).catch(() => null) : Promise.resolve(null));
    const covered = (v: RepoVisibility | null): AskResult | null => {
      const have = effectiveLevel(access, repo, now, v);
      if (!have || githubLevelRank(have) < githubLevelRank(level)) return null;
      const r = matchRule(access, repo, now, v);
      return { granted: true, level: have, expiresAt: r && r !== 'unknown' ? r.expiresAt : null };
    };
    // GitHub is read only when a one-toggle rule names the repo, or for a popup that will show: refusals come first.
    const needVis = needsVisibility(access, repo, now);
    if (!needVis) {
      const g = covered(null);
      if (g) return g;
    }
    if (this.recentlyDenied(callerId, repo)) {
      this.log({ workspaceId: callerId, repo, outcome: 'refused', level, op, code: 'recently-denied' });
      return { granted: false, message: msgDenied(repo) };
    }
    let vis = needVis ? await lookup() : null;
    if (needVis) {
      const g = covered(vis);
      if (g) return g;
    }
    const mismatch = visibilityMismatch(access, repo, now, vis);
    const refusal = mismatch && vis ? msgVisibility(repo, vis, mismatch) : msgPolicyDeny(repo);
    if (policy === 'deny') {
      this.log({ workspaceId: callerId, repo, outcome: 'refused', level, op, code: 'policy-deny', by: 'policy', ...(vis ? { visibility: vis } : {}) });
      return { granted: false, message: refusal };
    }
    if (policy === 'allow-read' && toggleExcluded(access, repo, now, vis)) {
      this.log({ workspaceId: callerId, repo, outcome: 'refused', level, op, code: 'visibility-excluded', by: 'policy', ...(vis ? { visibility: vis } : {}) });
      return { granted: false, message: refusal };
    }
    const key = keyOf(callerId, repo);
    const joined = this.waiting.get(key);
    if (joined) return this.join(joined, { level, op, reason });
    const tooMany = (): AskResult | null => {
      if (this.pendingFor(callerId) < MAX_PENDING_PER_WORKSPACE) return null;
      this.log({ workspaceId: callerId, repo, outcome: 'refused', level, op, code: 'too-many-pending', ...(vis ? { visibility: vis } : {}) });
      return { granted: false, message: msgTooManyPending(repo) };
    };
    const early = tooMany();
    if (early) return early;
    // No rule names the repo, so its visibility changes nothing above; the popup shows it.
    if (!needVis) vis = await lookup();
    const seen = vis ? { visibility: vis } : {};
    const session = typeof params.session === 'string' && /^[\w-]{1,128}$/.test(params.session) ? params.session : null;
    const tabName = session && this.deps.tabName ? await this.deps.tabName(callerId, session).catch(() => null) : null;
    // A request for the same key, or others for this workspace, may have opened while visibility and the tab name were read.
    const raced = this.waiting.get(key);
    if (raced) return this.join(raced, { level, op, reason });
    const late = tooMany();
    if (late) return late;
    const view: GithubAccessRequestView = {
      id: this.newId(),
      workspaceId: callerId,
      workspaceName: ws.name,
      tabName,
      repo,
      op,
      visibility: vis,
      level,
      reason,
      createdAt: now,
      timeoutAt: now + ASK_TIMEOUT_MS,
      ownerScope: mismatch && vis ? { public: vis === 'public', private: vis !== 'public' } : { public: true, private: true }
    };
    const result = new Promise<AskResult>((resolve) => {
      const p: Pending = { view, waiters: [resolve], cancelTimer: () => undefined, answering: false };
      this.waiting.set(key, p);
      p.cancelTimer = this.setTimer(() => {
        if (this.waiting.get(key) !== p || p.answering) return;
        this.timeOut(key, p);
      }, ASK_TIMEOUT_MS);
    });
    this.log({ workspaceId: callerId, repo, outcome: 'requested', level, op, ...seen, ...(reason ? { reason } : {}) });
    this.pendingChanged();
    try {
      this.deps.onNewRequest?.({ ...view });
    } catch {
      /* a notification never fails a request */
    }
    return result;
  }

  private join(p: Pending, o: { level: GithubAccessLevel; op: string; reason: string | null }): Promise<AskResult> {
    if (githubLevelRank(o.level) > githubLevelRank(p.view.level)) p.view.level = o.level;
    if (!p.view.reason && o.reason) p.view.reason = o.reason;
    this.log({ workspaceId: p.view.workspaceId, repo: p.view.repo, outcome: 'joined', level: o.level, op: o.op, ...(o.reason ? { reason: o.reason } : {}) });
    this.pendingChanged();
    return new Promise((resolve) => p.waiters.push(resolve));
  }

  private pendingFor(workspaceId: string): number {
    let n = 0;
    for (const p of this.waiting.values()) if (p.view.workspaceId === workspaceId) n++;
    return n;
  }

  private timeOut(key: string, p: Pending): void {
    const { workspaceId, repo, level, op, visibility } = p.view;
    this.log({ workspaceId, repo, outcome: 'timed-out', level, op, ...(visibility ? { visibility } : {}) });
    this.settle(key, { granted: false, message: msgNoAnswer(repo) }, p);
  }

  /** The user's answer from the popup; throws when the request isn't waiting or the answer is malformed. */
  async answer(requestId: string, raw: GithubAccessAnswer): Promise<void> {
    const entry = [...this.waiting].find(([, p]) => p.view.id === requestId);
    if (!entry) throw new Error('This request is no longer waiting.');
    const [key, p] = entry;
    const answer = validateAnswer(raw);
    if (p.answering) throw new Error('This request is already being answered.');
    p.answering = true;
    try {
      await this.apply(key, p, answer);
    } finally {
      p.answering = false;
      if (this.waiting.get(key) === p && p.view.timeoutAt <= this.now()) this.timeOut(key, p);
    }
  }

  private async apply(key: string, p: Pending, answer: GithubAccessAnswer): Promise<void> {
    const { workspaceId, repo } = p.view;
    const login = (await this.deps.login().catch(() => null)) ?? undefined;
    const seen = p.view.visibility ? { visibility: p.view.visibility } : {};
    if (!answer.allow) {
      this.denied.set(key, this.now() + DENY_MEMORY_MS);
      this.log({ workspaceId, repo, outcome: 'denied', level: p.view.level, op: p.view.op, login, by: 'user', ...seen });
      this.settle(key, { granted: false, message: msgDenied(repo) }, p);
      return;
    }
    const owner = answer.scope === 'owner';
    const pattern = owner ? `${repo.slice(0, repo.indexOf('/'))}/*` : repo;
    const toggles: GithubToggles = owner ? p.view.ownerScope : { public: true, private: true };
    const ms = GITHUB_GRANT_DURATIONS.find((d) => d.value === answer.duration)!.ms;
    const now = this.now();
    const rule: GithubRule =
      ms === null
        ? { pattern, ...toggles, level: answer.level, expiresAt: null }
        : { pattern, ...toggles, level: answer.level, expiresAt: now + ms, id: this.newId(), grantedAt: now, login: login ?? null };
    const next = await this.deps.updateWorkspace(workspaceId, (w) => {
      const a = w.githubAccess;
      const rules = [rule, ...(a?.rules ?? []).filter((r) => r.expiresAt === null || r.expiresAt > now)];
      if (rules.length > MAX_GITHUB_RULES) throw new Error(`This workspace already has ${MAX_GITHUB_RULES} GitHub access rules.`);
      return { ...(a ?? {}), rules };
    });
    if (!next) {
      this.settle(key, { granted: false, message: MSG_NOT_CONTAINER }, p);
      return;
    }
    if (rule.id) this.schedule(workspaceId, rule);
    this.log({
      workspaceId, repo, outcome: 'approved', level: rule.level, duration: answer.duration, pattern, toggles: togglesLabel(toggles),
      op: p.view.op, login, by: 'user', ...seen, ...(rule.expiresAt !== null ? { expiresAt: rule.expiresAt } : {})
    });
    this.deps.accessChanged(workspaceId);
    this.settle(key, { granted: true, level: rule.level, expiresAt: rule.expiresAt }, p);
  }

  /** Schedule expiry for every stored temporary rule; overdue ones expire now. */
  async restore(): Promise<void> {
    for (const w of await this.deps.listWorkspaces()) {
      for (const r of w.githubAccess?.rules ?? []) {
        if (!r.id || r.expiresAt === null) continue;
        if (r.expiresAt <= this.now()) await this.expire(w.id, r.id);
        else this.schedule(w.id, r);
      }
    }
  }

  /** The form's × on a temporary row. */
  revokeGrant(workspaceId: string, grantId: string): Promise<void> {
    return this.removeGrant(workspaceId, grantId, 'revoked');
  }

  forgetWorkspace(workspaceId: string): void {
    for (const [k, p] of this.waiting) if (p.view.workspaceId === workspaceId) this.settle(k, { granted: false, message: MSG_NOT_CONTAINER });
    for (const [k, cancel] of this.grantTimers) {
      if (k.startsWith(`${workspaceId}\n`)) {
        cancel();
        this.grantTimers.delete(k);
      }
    }
    for (const k of this.denied.keys()) if (k.startsWith(`${workspaceId}\n`)) this.denied.delete(k);
  }

  private schedule(workspaceId: string, r: GithubRule): void {
    const id = r.id!;
    const expiresAt = r.expiresAt!;
    const k = keyOf(workspaceId, id);
    this.grantTimers.get(k)?.();
    const arm = (): void => {
      const left = expiresAt - this.now();
      this.grantTimers.set(
        k,
        this.setTimer(() => {
          if (expiresAt > this.now()) arm();
          else void this.expire(workspaceId, id);
        }, Math.max(0, Math.min(left, MAX_TIMER_MS)))
      );
    };
    arm();
  }

  private expire(workspaceId: string, grantId: string): Promise<void> {
    return this.removeGrant(workspaceId, grantId, 'expired');
  }

  private async removeGrant(workspaceId: string, grantId: string, outcome: 'expired' | 'revoked'): Promise<void> {
    const k = keyOf(workspaceId, grantId);
    this.grantTimers.get(k)?.();
    this.grantTimers.delete(k);
    let removed: GithubRule | undefined;
    await this.deps.updateWorkspace(workspaceId, (w) => {
      removed = w.githubAccess?.rules.find((r) => r.id === grantId);
      return withoutRule(w.githubAccess, grantId);
    });
    const r = removed as GithubRule | undefined;
    if (!r) return;
    const login = outcome === 'revoked' ? ((await this.deps.login().catch(() => null)) ?? r.login ?? undefined) : (r.login ?? undefined);
    this.log({
      workspaceId, repo: r.pattern, outcome, level: r.level, pattern: r.pattern, toggles: togglesLabel(r),
      by: outcome === 'revoked' ? 'user' : 'timer', ...(r.expiresAt !== null ? { expiresAt: r.expiresAt } : {}), ...(login ? { login } : {})
    });
    this.deps.accessChanged(workspaceId);
  }

  /** `expect`: settle only that request, not a newer one that reused the key. */
  private settle(key: string, r: AskResult, expect?: Pending): void {
    const p = this.waiting.get(key);
    if (!p || (expect && p !== expect)) return;
    this.waiting.delete(key);
    p.cancelTimer();
    for (const w of p.waiters) w(r);
    this.pendingChanged();
  }

  private pendingChanged(): void {
    try {
      this.deps.onPendingChanged(this.pending());
    } catch {
      /* a listener never fails a request */
    }
  }

  private log(e: AccessAuditEntry): void {
    try {
      this.deps.log(e);
    } catch {
      /* logging never fails a request */
    }
  }
}

function validateAnswer(raw: unknown): GithubAccessAnswer {
  const a = raw as Record<string, unknown> | null;
  if (!a || typeof a !== 'object') throw new Error('Malformed answer');
  if (a.allow === false) return { allow: false };
  if (a.allow !== true) throw new Error('Malformed answer');
  if (!GITHUB_GRANT_DURATIONS.some((d) => d.value === a.duration)) throw new Error('Unknown duration');
  if (!isLevel(a.level)) throw new Error('Unknown level');
  if (a.scope !== 'repo' && a.scope !== 'owner') throw new Error('Unknown scope');
  return { allow: true, duration: a.duration as GithubGrantDuration, level: a.level, scope: a.scope };
}
