// Answers `fleet/githubToken` and `fleet/githubRevoke` for a container
// workspace: authorize the repo against the manifest's rules at call time (or
// tell the helper to ask the user first), scope the
// signed-in user's token to that one repo at the workspace's level, and revoke
// it when the operation ends, its access changes, the sign-in changes, or 15
// minutes pass. Spec: 2026-12-23-workspace-github-tokens-design.md (D207–D218,
// D219–, D237).
//
// An outstanding token is held in memory, keyed by its SHA-256, and journaled
// in the vault before it is handed out, so the next start can revoke what a
// quit or crash left behind. It is never logged or returned anywhere but to the
// workspace it was minted for.

import { createHash } from 'node:crypto';
import {
  DEFAULT_GITHUB_AGENT_MAX_MINUTES,
  DEFAULT_GITHUB_TOKEN_MINUTES,
  GITHUB_ACCESS_LEVELS,
  MAX_GITHUB_TOKEN_MINUTES,
  effectiveLevel,
  parseRequestedTokenMinutes,
  githubLevelRank,
  needsVisibility,
  parseGithubRepo,
  toggleExcluded,
  visibilityMismatch,
  type GithubAccess,
  type GithubAccessLevel,
  type GithubTokenLifetime,
  type RepoVisibility
} from '../../preload/githubTokenTypes.js';
import { maskGithubTokens, msgDenied, msgPolicyDeny, msgVisibility } from './accessRequests.js';
import type { Permissions } from '../../host/appToken.js';
import { DESKTOP_READ_ONLY_REPOS, clampToRead } from './userTokens.js';
import type { UserMinter, UserSourceResult } from './userSource.js';
import type { JournalEntry, TokenJournal } from './tokenJournal.js';

export const GITHUB_TOKEN_METHOD = 'fleet/githubToken';
export const GITHUB_REVOKE_METHOD = 'fleet/githubRevoke';
/** The default token lifetime: anything still outstanding after it is revoked. */
export const SWEEP_AFTER_MS = DEFAULT_GITHUB_TOKEN_MINUTES * 60_000;
const MINUTE_MS = 60_000;
/** Revoked tokens remembered so a helper whose command failed can say why (bounded). */
const REMEMBER_REVOKED = 1000;
const REMEMBER_REVOKED_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
/** A failed revoke is retried on the sweep tick after this, doubling up to REVOKE_RETRY_MAX_MS. */
export const REVOKE_RETRY_BASE_MS = 60_000;
export const REVOKE_RETRY_MAX_MS = 15 * 60_000;
/** Attempts per run; after the last one the journal record waits for the next start. */
export const MAX_REVOKE_ATTEMPTS = 8;
const MAX_TOKEN_CHARS = 512;

export const MSG_NOT_CONTAINER = 'claude-fleet: GitHub access is only available in container workspaces.';
export const msgAboveAgentMax = (repo: string, minutes: number, max: number): string =>
  `claude-fleet: a ${minutes}-minute GitHub token for ${repo} is longer than this workspace's agent maximum of ${max} min, and it wasn't approved in the app. Ask for ${max} or less, or raise the maximum under Edit workspace → GitHub access.`;
export const msgRevokedLifetime = (repo: string, minutes: number, max: number): string =>
  `claude-fleet: the GitHub token for ${repo} was revoked after ${minutes} min, this workspace's token lifetime, while the command was still using it. ` +
  `For a longer operation, put CLAUDE_FLEET_GH_TOKEN_MINUTES=<minutes> in front of the command (e.g. CLAUDE_FLEET_GH_TOKEN_MINUTES=${max > minutes ? max : Math.min(minutes * 2, MAX_GITHUB_TOKEN_MINUTES)} git push); ` +
  `up to ${max} is granted at once, longer asks the user in the app.`;
export const msgRevokedShort = (repo: string, seconds: number): string =>
  `claude-fleet: the GitHub token for ${repo} was revoked after ${seconds} s, the short lifetime set with set_credential_lifetime for testing, while the command was still using it. ` +
  `Run clear_credential_lifetime (or wait for the test window to end) to get normal tokens again.`;
export const msgRevokedSignIn = (repo: string): string =>
  `claude-fleet: the GitHub token for ${repo} was revoked while the command was using it, because claude-fleet's GitHub sign-in changed. Retry the command.`;
export const msgRevokedAccess = (repo: string): string =>
  `claude-fleet: the GitHub token for ${repo} was revoked while the command was using it, because this workspace's GitHub access to ${repo} changed. Retry; if it's refused, ask for access.`;
export const MSG_NOT_JOURNALED = "claude-fleet: the GitHub token couldn't be saved for revocation (secret storage failed), so it was revoked. Retry.";
export const MSG_ACCESS_CHANGED = "claude-fleet: this workspace's GitHub access changed during the request. Retry.";
export const msgNotInList = (repo: string): string =>
  `claude-fleet: ${repo} isn't in this workspace's GitHub access. Add it under Edit workspace → GitHub access.`;
export { msgDenied, msgPolicyDeny, msgVisibility };
export const msgNotReady = (message: string): string => `claude-fleet: ${message}`;
export const msgNoAccess = (repo: string, login: string): string =>
  `claude-fleet: the GitHub App isn't installed on ${repo.slice(0, repo.indexOf('/'))}, or ${login} doesn't have access to ${repo}.`;
export const msgUnauthorized = (repo: string): string =>
  `claude-fleet: GitHub refused the client secret or your sign-in (401) for ${repo}. Check the client secret in Settings → Account, or sign in again.`;
export const msgRefused = (repo: string, status: number, githubMessage?: string): string =>
  `claude-fleet: GitHub refused a token for ${repo}: ${status}${githubMessage ? ` (${githubMessage.replace(/\.$/, '')})` : ''}.`;
export const msgPermissions = (repo: string, level: GithubAccessLevel, permissions: Permissions, githubMessage?: string): string =>
  `claude-fleet: GitHub refused a ${level} token for ${repo}: the GitHub App installation on ${repo.slice(0, repo.indexOf('/'))} or your sign-in doesn't grant ${formatPermissions(permissions)}. ` +
  'Check the App\'s repository permissions, accept any pending permission change on the installation, or sign in again in Settings → Account.' +
  (githubMessage ? ` GitHub said: ${githubMessage.replace(/\.$/, '')}.` : '');

const formatPermissions = (p: Permissions): string =>
  Object.entries(p)
    .map(([k, v]) => `${k}: ${v}`)
    .join(', ');

/** D211: the level is a ceiling; each token asks for exactly this. */
export function levelPermissions(level: GithubAccessLevel): Permissions {
  const read: Permissions = { contents: 'read', issues: 'read', metadata: 'read', pull_requests: 'read' };
  if (level === 'read') return read;
  if (level === 'write') return { ...read, contents: 'write' };
  const prs: Permissions = { ...read, contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', actions: 'read', statuses: 'read' };
  if (level === 'write-prs') return prs;
  return { ...prs, actions: 'write', workflows: 'write' };
}

export interface TokenBrokerWorkspace {
  id: string;
  kind: string;
  githubAccess?: GithubAccess;
}

/** Audit record; never carries a token. */
export interface TokenBrokerLogEntry {
  workspaceId: string;
  repo: string;
  outcome: 'issued' | 'refused' | 'error' | 'revoked' | 'swept' | 'revoke-failed' | 'expired';
  /** GitHub's status, an error name or a refusal reason. */
  code?: string;
  /** The GitHub user the token acts as. */
  login?: string;
  /** The repository's visibility, when a rule's toggles needed it. */
  visibility?: RepoVisibility;
  level?: GithubAccessLevel;
  issuedAt?: number;
  revokedAt?: number;
  expiresAt?: number;
  /** Why a revoke ran. */
  cause?: RevokeCause;
  /** The lifetime the token was issued with. */
  lifetimeMinutes?: number;
  /** A short test lifetime (set_credential_lifetime) the token was issued with instead. */
  lifetimeSeconds?: number;
  /** GitHub's own error message on a refusal (bounded, token-masked). */
  githubMessage?: string;
  /** Revoke attempt number, from 1. */
  attempt?: number;
  /** After a failed revoke: retried this run, left for the next start, or dropped (GitHub says the token is already invalid). */
  retry?: 'scheduled' | 'next-start' | 'dropped';
}

export interface TokenBrokerDeps {
  readWorkspace: (id: string) => Promise<TokenBrokerWorkspace | null>;
  /** The signed-in user's minter, or why there is none. */
  source: () => Promise<UserSourceResult>;
  journal: TokenJournal;
  now?: () => number;
  log?: (e: TokenBrokerLogEntry) => void;
  /** Issued or outstanding counts changed for the workspace. */
  onTokensChanged?: (workspaceId: string) => void;
  /** Present when uncovered repos can be asked for (accessRequests.ts). */
  requests?: {
    recentlyDenied: (workspaceId: string, repo: string) => boolean;
    /** Consumes a user approval for a token of at least `minutes` above the agent maximum; present when such requests can be asked. */
    takeLifetime?: (workspaceId: string, repo: string, minutes: number) => boolean;
  };
  /** The workspace's resolved token lifetime; defaults when absent. */
  lifetime?: (workspaceId: string) => Promise<GithubTokenLifetime>;
  /** An active short test lifetime (set_credential_lifetime) in seconds, or null; caps every token's lifetime. */
  shortLifetimeSeconds?: (workspaceId: string) => number | null;
  /** Run a sweep at `atMs`: a token is due sooner than the regular sweep tick. */
  scheduleSweep?: (atMs: number) => void;
  /** The repository's visibility (cached, base token); throws GithubScopeError when GitHub won't say. */
  visibility?: (repo: string) => Promise<RepoVisibility>;
  /** The cached visibility, if fresh; no network. */
  peekVisibility?: (repo: string) => RepoVisibility | null;
}

/** A refusal whose message is the one line the helper prints. */
export class GithubTokenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GithubTokenError';
  }
}

export interface GithubTokenReply {
  token: string;
  expiresAt: string;
  /** When the host revokes it: the lifetime, or GitHub's expiry if sooner. */
  revokeAt: string;
}

/** The helper should ask the user (`fleet/githubAsk`), then retry with `asked: true`. */
export interface GithubAskReply {
  ask: true;
  /** The repo is covered; the ask is for a token longer than the agent maximum. */
  lifetime?: true;
}

interface Outstanding extends JournalEntry {
  revoke: () => Promise<void>;
  revokeAt: number;
  lifetimeMinutes: number;
  agentMaxMinutes: number;
  shortSeconds: number | null;
}

interface Revoked {
  workspaceId: string;
  repo: string;
  cause: RevokeCause;
  at: number;
  lifetimeMinutes: number;
  agentMaxMinutes: number;
  shortSeconds: number | null;
}

const SIGN_IN_CAUSES: ReadonlySet<RevokeCause> = new Set(['sign-out', 'sign-in', 'sign-in-revoked', 'client-secret', 'client-id']);
const ACCESS_CAUSES: ReadonlySet<RevokeCause> = new Set(['access', 'visibility']);

/** Why a token the helper still held was revoked, for the causes a retry or a longer lifetime can fix. */
function revokedMessage(r: Revoked): string | null {
  if (r.cause === 'sweep') return r.shortSeconds !== null ? msgRevokedShort(r.repo, r.shortSeconds) : msgRevokedLifetime(r.repo, r.lifetimeMinutes, r.agentMaxMinutes);
  if (SIGN_IN_CAUSES.has(r.cause)) return msgRevokedSignIn(r.repo);
  if (ACCESS_CAUSES.has(r.cause)) return msgRevokedAccess(r.repo);
  return null;
}

/** A revoke that failed and stays journaled until it succeeds, GitHub calls the token invalid, or it expires. */
interface PendingRevoke {
  entry: JournalEntry;
  revoke: () => Promise<void>;
  outcome: 'revoked' | 'swept';
  cause: RevokeCause;
  attempts: number;
  nextAt: number;
  inFlight: boolean;
}

/** 401/404 from the revoke endpoint: retrying can't help. */
const TERMINAL_REVOKE_CODES = new Set(['401', '404']);

/** Revokes a token journaled by an earlier run with the secret saved for its client ID. */
export type RecoverRevoke = (clientId: string, token: string) => Promise<'revoked' | 'no-secret'>;

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

function auditOf(e: JournalEntry, cause: RevokeCause): Omit<TokenBrokerLogEntry, 'outcome'> {
  return { workspaceId: e.workspaceId, repo: e.repo, login: e.login, level: e.level, issuedAt: e.issuedAt, expiresAt: e.expiresAt, cause };
}

/** What the scope request asked for: read-only repos are clamped as scopeUserToken clamps them. */
function requested(repo: string, level: GithubAccessLevel): Permissions {
  const p = levelPermissions(level);
  return DESKTOP_READ_ONLY_REPOS.includes(repo.toLowerCase()) ? clampToRead(p) : p;
}

/** `scope` is set for a failed token scope request; other GitHub calls (visibility) keep the 403/404/422 no-access line. */
function refusal(
  err: unknown,
  repo: string,
  login: string | null,
  scope?: { level: GithubAccessLevel }
): { message: string; code: string; refused: boolean; githubMessage?: string } {
  const e = err as { name?: unknown; githubStatus?: unknown; githubMessage?: unknown };
  const gs = typeof e?.githubStatus === 'number' ? e.githubStatus : null;
  const gm = e?.name === 'GithubScopeError' && typeof e.githubMessage === 'string' && e.githubMessage ? e.githubMessage : undefined;
  const withGm = gm ? { githubMessage: gm } : {};
  const noAccess = (status: number): string => (login && repo.includes('/') ? msgNoAccess(repo, login) : msgRefused(repo, status, gm));
  if (gs === 401) return { message: msgUnauthorized(repo), code: '401', refused: true, ...withGm };
  if (gs !== null && [403, 404, 422].includes(gs)) {
    const r = { code: String(gs), refused: true, ...withGm };
    if (!scope || gs === 404 || /not installed/i.test(gm ?? '')) return { message: noAccess(gs), ...r };
    // A bare 422 from the scope request is a permission set GitHub won't grant.
    if ((/permission/i.test(gm ?? '') || (gs === 422 && !gm)) && repo.includes('/')) return { message: msgPermissions(repo, scope.level, requested(repo, scope.level), gm), ...r };
    return { message: msgRefused(repo, gs, gm), ...r };
  }
  const code = gs !== null ? String(gs) : typeof e?.name === 'string' ? e.name.slice(0, 64) : 'Error';
  // Only GithubScopeError's own message is known token-free.
  const detail = e?.name === 'GithubScopeError' && err instanceof Error ? err.message.slice(0, 160) : 'unexpected error';
  return { message: `claude-fleet: GitHub error for ${repo}: ${detail}.`, code, refused: false, ...withGm };
}

export type RevokeCause = 'op-end' | 'sweep' | 'access' | 'visibility' | 'workspace-removed' | 'access-changed-mid-mint' | 'sign-out' | 'sign-in' | 'sign-in-revoked' | 'client-secret' | 'client-id' | 'undelivered' | 'not-journaled' | 'restart';

export class GithubTokenBroker {
  private readonly outstanding = new Map<string, Outstanding>();
  private readonly revoked = new Map<string, Revoked>();
  private readonly retrying = new Map<string, PendingRevoke>();
  private readonly issued = new Map<string, number[]>();
  private readonly lastUsed = new Map<string, number>();
  /** Bumped when a workspace's access changes or it's removed (per id), or on revokeAll (global). */
  private readonly wsEpoch = new Map<string, number>();
  private epoch = 0;
  private readonly now: () => number;

  constructor(private readonly deps: TokenBrokerDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** `callerId` is the listener's workspace; `params` is the untrusted request body. Never asks. */
  async token(callerId: string, params: unknown): Promise<GithubTokenReply> {
    return (await this.issue(callerId, params, false)) as GithubTokenReply;
  }

  /** `fleet/githubToken`: a token, or `{ ask: true }` when the user should be asked first. */
  tokenOrAsk(callerId: string, params: unknown): Promise<GithubTokenReply | GithubAskReply> {
    return this.issue(callerId, params, true);
  }

  private async issue(callerId: string, params: unknown, canAsk: boolean): Promise<GithubTokenReply | GithubAskReply> {
    const p = params as { repo?: unknown; level?: unknown; asked?: unknown; minutes?: unknown } | null;
    const raw = p?.repo;
    const want = typeof p?.level === 'string' && (GITHUB_ACCESS_LEVELS as readonly string[]).includes(p.level) ? (p.level as GithubAccessLevel) : null;
    const mayAsk = canAsk && p?.asked !== true;
    const repo = parseGithubRepo(raw);
    // Echoed into the refusal and the log: bounded, and anything token-shaped masked.
    const shown = maskGithubTokens(repo ?? String(raw ?? '').replace(/[^\w./-]/g, '?').slice(0, 140));
    const wsEpochAt = (): number => this.wsEpoch.get(callerId) ?? 0;
    let login: string | null = null;
    try {
      const startGlobal = this.epoch;
      const startWs = wsEpochAt();
      const auth = await this.authorize(callerId, repo, shown, want, mayAsk);
      if (auth === 'ask') return { ask: true };
      const { minter, level } = auth;
      const seen = auth.visibility ? { visibility: auth.visibility } : {};
      login = minter.login;
      const life = this.deps.lifetime
        ? await this.deps.lifetime(callerId)
        : { minutes: DEFAULT_GITHUB_TOKEN_MINUTES, agentMaxMinutes: DEFAULT_GITHUB_AGENT_MAX_MINUTES };
      const wanted = parseRequestedTokenMinutes(p?.minutes);
      const minutes = wanted ?? life.minutes;
      const short = this.deps.shortLifetimeSeconds?.(callerId) ?? null;
      const shortSeconds = short !== null && short * 1000 < minutes * MINUTE_MS ? short : null;
      // A short test lifetime caps the token anyway, so a longer one is never asked for while it lasts.
      if (wanted !== null && wanted > life.agentMaxMinutes && shortSeconds === null) {
        const take = this.deps.requests?.takeLifetime;
        const approved = p?.asked === true && !!take?.(callerId, repo!, wanted);
        if (!approved) {
          if (mayAsk && take) return { ask: true, lifetime: true };
          this.log({ workspaceId: callerId, repo: repo!, outcome: 'refused', code: 'above-agent-max', login, level, lifetimeMinutes: wanted });
          throw new GithubTokenError(msgAboveAgentMax(repo!, wanted, life.agentMaxMinutes));
        }
      }
      let t: { token: string; clientId: string; expiresAt: number; revoke: () => Promise<void> };
      try {
        t = await minter.mint(repo!, levelPermissions(level));
      } catch (err) {
        const r = refusal(err, shown, login, { level });
        this.log({ workspaceId: callerId, repo: shown, outcome: r.refused ? 'refused' : 'error', code: r.code, login, level, ...(r.githubMessage ? { githubMessage: r.githubMessage } : {}) });
        throw new GithubTokenError(r.message);
      }
      const issuedAt = this.now();
      const key = sha256(t.token);
      const entry: JournalEntry = { token: t.token, clientId: t.clientId, workspaceId: callerId, repo: repo!, level, login, issuedAt, expiresAt: t.expiresAt };
      const revokeAt = Math.min(issuedAt + (shortSeconds !== null ? shortSeconds * 1000 : minutes * MINUTE_MS), t.expiresAt);
      this.outstanding.set(key, { ...entry, revoke: t.revoke, revokeAt, lifetimeMinutes: minutes, agentMaxMinutes: life.agentMaxMinutes, shortSeconds });
      try {
        await this.deps.journal.add(key, entry);
      } catch {
        await this.revokeEntries([key], 'revoked', 'not-journaled');
        throw new GithubTokenError(MSG_NOT_JOURNALED);
      }
      if (this.epoch !== startGlobal || wsEpochAt() !== startWs) {
        // A revoke ran while minting without this token. After a revoke-all (sign-in, client ID or secret) it never survives.
        let still = false;
        if (this.epoch === startGlobal) {
          try {
            const now = await this.authorize(callerId, repo, shown, want, false);
            still = now !== 'ask' && now.level === level && now.minter.login === login;
          } catch {
            /* refused now */
          }
        }
        if (!still) {
          await this.revokeEntries([key], 'revoked', 'access-changed-mid-mint');
          throw new GithubTokenError(MSG_ACCESS_CHANGED);
        }
      }
      const list = (this.issued.get(callerId) ?? []).filter((ts) => issuedAt - ts < HOUR_MS);
      list.push(issuedAt);
      this.issued.set(callerId, list);
      this.lastUsed.set(callerId, issuedAt);
      this.log({
        workspaceId: callerId, repo: repo!, outcome: 'issued', login, level, issuedAt, expiresAt: t.expiresAt,
        ...(shortSeconds !== null ? { lifetimeSeconds: shortSeconds } : { lifetimeMinutes: minutes }), ...seen
      });
      this.changed(callerId);
      try {
        this.deps.scheduleSweep?.(revokeAt);
      } catch {
        /* the regular sweep still runs */
      }
      return { token: t.token, expiresAt: new Date(t.expiresAt).toISOString(), revokeAt: new Date(revokeAt).toISOString() };
    } catch (err) {
      if (err instanceof GithubTokenError) throw err;
      const r = refusal(err, shown, login);
      this.log({ workspaceId: callerId, repo: shown, outcome: 'error', code: r.code, ...(login ? { login } : {}), ...(r.githubMessage ? { githubMessage: r.githubMessage } : {}) });
      throw new GithubTokenError(r.message);
    }
  }

  /**
   * The level to mint `repo` at, 'ask' when the user should be asked first, or
   * a thrown refusal. `want` is the level the operation needs (null: any).
   */
  private async authorize(
    callerId: string,
    repo: string | null,
    shown: string,
    want: GithubAccessLevel | null,
    mayAsk: boolean
  ): Promise<{ minter: UserMinter; level: GithubAccessLevel; visibility?: RepoVisibility } | 'ask'> {
    const refuse = (message: string, code: string): never => {
      this.log({ workspaceId: callerId, repo: shown, outcome: 'refused', code });
      throw new GithubTokenError(message);
    };
    const ws = await this.deps.readWorkspace(callerId);
    if (!ws || ws.kind !== 'container') return refuse(MSG_NOT_CONTAINER, 'not-container');
    const src = await this.deps.source();
    if (!src.ok) return refuse(msgNotReady(src.message), src.reason);
    if (!repo) return refuse(msgNotInList(shown), 'not-in-list');
    const access = ws.githubAccess;
    let vis: RepoVisibility | null = null;
    if (needsVisibility(access, repo, this.now()) && this.deps.visibility) {
      try {
        vis = await this.deps.visibility(repo);
      } catch (err) {
        const r = refusal(err, shown, src.minter.login);
        return refuse(r.message, `visibility-${r.code}`);
      }
    }
    const seen = vis ? { visibility: vis } : {};
    const have = effectiveLevel(access, repo, this.now(), vis);
    if (have && (!want || githubLevelRank(have) >= githubLevelRank(want))) return { minter: src.minter, level: have, ...seen };
    const denied = this.deps.requests?.recentlyDenied(callerId, repo) ?? false;
    const policy = access?.requests ?? 'ask';
    const excluded = policy === 'allow-read' && toggleExcluded(access, repo, this.now(), vis);
    if (mayAsk && this.deps.requests && policy !== 'deny' && !excluded && !denied) return 'ask';
    if (have) return { minter: src.minter, level: have, ...seen };
    const mismatch = visibilityMismatch(access, repo, this.now(), vis);
    const refuseSeen = (message: string, code: string): never => {
      this.log({ workspaceId: callerId, repo: shown, outcome: 'refused', code, ...seen });
      throw new GithubTokenError(message);
    };
    if (denied) return refuseSeen(msgDenied(shown), 'recently-denied');
    if (mismatch && vis) return refuseSeen(msgVisibility(shown, vis, mismatch), 'visibility-excluded');
    if (policy === 'deny') return refuseSeen(msgPolicyDeny(shown), 'policy-deny');
    return refuseSeen(msgNotInList(shown), 'not-in-list');
  }

  /**
   * Revoke `params.token` if this workspace was issued it and it's outstanding.
   * When the host already revoked it for a reason the agent can act on,
   * `message` says why (the helper prints it after a failed command).
   */
  async revokeToken(callerId: string, params: unknown): Promise<{ revoked: boolean; message?: string }> {
    const token = (params as { token?: unknown } | null)?.token;
    if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_CHARS) return { revoked: false };
    const key = sha256(token);
    const e = this.outstanding.get(key);
    if (!e || e.workspaceId !== callerId) {
      const r = this.revoked.get(key);
      const message = r && r.workspaceId === callerId && this.now() - r.at < REMEMBER_REVOKED_MS ? revokedMessage(r) : null;
      return message ? { revoked: false, message } : { revoked: false };
    }
    await this.revokeEntries([key], 'revoked', 'op-end');
    return { revoked: true };
  }

  /** The reply carrying `token` to `callerId` couldn't be sent (the helper gave up or exited). */
  async revokeUndelivered(callerId: string, token: string): Promise<void> {
    const key = sha256(token);
    if (this.outstanding.get(key)?.workspaceId === callerId) await this.revokeEntries([key], 'revoked', 'undelivered');
  }

  /** Revoke what's been outstanding past SWEEP_AFTER_MS; drop what's expired. */
  async sweep(): Promise<void> {
    const now = this.now();
    const due: string[] = [];
    const expired: string[] = [];
    for (const [k, e] of this.outstanding) {
      if (e.expiresAt <= now) {
        this.outstanding.delete(k);
        expired.push(k);
        this.log({ workspaceId: e.workspaceId, repo: e.repo, outcome: 'expired', login: e.login, level: e.level, issuedAt: e.issuedAt, expiresAt: e.expiresAt });
        this.changed(e.workspaceId);
      } else if (now >= e.revokeAt) due.push(k);
    }
    await Promise.all([this.unjournal(expired), this.revokeEntries(due, 'swept', 'sweep'), this.retryDue(now)]);
  }

  /**
   * At start: revoke every token an earlier run journaled and drop the expired
   * ones. A revoke that fails stays journaled and is retried by `sweep`. Call
   * before serving requests: the journal is read first, so tokens minted
   * meanwhile are left alone.
   */
  async recover(revoke: RecoverRevoke): Promise<void> {
    let entries: Array<[string, JournalEntry]>;
    try {
      entries = await this.deps.journal.list();
    } catch {
      return;
    }
    const now = this.now();
    const done: string[] = [];
    await Promise.all(
      entries.map(async ([k, e]) => {
        if (e.expiresAt <= now) {
          this.log({ ...auditOf(e, 'restart'), outcome: 'expired' });
          done.push(k);
          return;
        }
        const pending = this.pending(e, 'revoked', 'restart', async () => {
          if ((await revoke(e.clientId, e.token)) === 'no-secret') throw Object.assign(new Error('no secret'), { name: 'no-secret' });
        });
        if (await this.attempt(k, pending)) done.push(k);
      })
    );
    await this.unjournal(done);
  }

  /** The workspace's rules or policy changed: revoke tokens above what `next` now gives their repo. */
  accessChanged(workspaceId: string, next: GithubAccess | undefined): Promise<void> {
    this.wsEpoch.set(workspaceId, (this.wsEpoch.get(workspaceId) ?? 0) + 1);
    const now = this.now();
    const beyond = (e: Outstanding): boolean => {
      const level = effectiveLevel(next, e.repo, now, this.deps.peekVisibility?.(e.repo) ?? null);
      return !level || githubLevelRank(level) < githubLevelRank(e.level);
    };
    return this.revokeEntries(this.keysWhere((e) => e.workspaceId === workspaceId && beyond(e)), 'revoked', 'access');
  }

  /** A refreshed lookup found `repo` changed visibility: revoke tokens for it that no rule now allows. */
  async visibilityChanged(repo: string, vis: RepoVisibility): Promise<void> {
    const r = repo.toLowerCase();
    const workspaces = new Set([...this.outstanding.values()].filter((e) => e.repo === r).map((e) => e.workspaceId));
    await Promise.all(
      [...workspaces].map(async (id) => {
        this.wsEpoch.set(id, (this.wsEpoch.get(id) ?? 0) + 1);
        const ws = await this.deps.readWorkspace(id).catch(() => null);
        const level = ws ? effectiveLevel(ws.githubAccess, r, this.now(), vis) : null;
        const beyond = (e: Outstanding): boolean => e.workspaceId === id && e.repo === r && (!level || githubLevelRank(level) < githubLevelRank(e.level));
        await this.revokeEntries(this.keysWhere(beyond), 'revoked', 'visibility');
      })
    );
  }

  /** The workspace was removed. */
  forgetWorkspace(workspaceId: string): Promise<void> {
    this.wsEpoch.set(workspaceId, (this.wsEpoch.get(workspaceId) ?? 0) + 1);
    this.issued.delete(workspaceId);
    this.lastUsed.delete(workspaceId);
    return this.revokeEntries(this.keysWhere((e) => e.workspaceId === workspaceId), 'revoked', 'workspace-removed');
  }

  /** The sign-in or the App credentials changed. */
  revokeAll(cause: RevokeCause): Promise<void> {
    this.epoch++;
    return this.revokeEntries([...this.outstanding.keys()], 'revoked', cause);
  }

  usage(workspaceId: string): { issuedLastHour: number; lastUsedAt: number | null; outstanding: number } {
    const now = this.now();
    let outstanding = 0;
    for (const e of this.outstanding.values()) if (e.workspaceId === workspaceId && e.expiresAt > now) outstanding++;
    return {
      issuedLastHour: (this.issued.get(workspaceId) ?? []).filter((ts) => now - ts < HOUR_MS).length,
      lastUsedAt: this.lastUsed.get(workspaceId) ?? null,
      outstanding
    };
  }

  private keysWhere(pred: (e: Outstanding) => boolean): string[] {
    return [...this.outstanding].filter(([, e]) => pred(e)).map(([k]) => k);
  }

  private async revokeEntries(keys: string[], outcome: 'revoked' | 'swept', cause: RevokeCause): Promise<void> {
    const entries = keys.map((k) => [k, this.outstanding.get(k)] as const).filter((x): x is readonly [string, Outstanding] => !!x[1]);
    for (const [k, e] of entries) {
      this.outstanding.delete(k);
      this.remember(k, e, cause);
    }
    const done: string[] = [];
    await Promise.all(
      entries.map(async ([k, e]) => {
        const { revoke, ...entry } = e;
        if (await this.attempt(k, this.pending(entry, outcome, cause, revoke))) done.push(k);
        this.changed(e.workspaceId);
      })
    );
    await this.unjournal(done);
  }

  private remember(key: string, e: Outstanding, cause: RevokeCause): void {
    this.revoked.delete(key);
    this.revoked.set(key, { workspaceId: e.workspaceId, repo: e.repo, cause, at: this.now(), lifetimeMinutes: e.lifetimeMinutes, agentMaxMinutes: e.agentMaxMinutes, shortSeconds: e.shortSeconds });
    while (this.revoked.size > REMEMBER_REVOKED) this.revoked.delete(this.revoked.keys().next().value as string);
  }

  private pending(entry: JournalEntry, outcome: 'revoked' | 'swept', cause: RevokeCause, revoke: () => Promise<void>): PendingRevoke {
    return { entry, revoke, outcome, cause, attempts: 0, nextAt: 0, inFlight: false };
  }

  /** One revoke attempt, audited. True when the journal record can go. */
  private async attempt(key: string, p: PendingRevoke): Promise<boolean> {
    p.attempts++;
    p.inFlight = true;
    const audit = { ...auditOf(p.entry, p.cause), attempt: p.attempts };
    try {
      await p.revoke();
      this.retrying.delete(key);
      this.log({ ...audit, outcome: p.outcome, revokedAt: this.now() });
      return true;
    } catch (err) {
      const code = refusal(err, p.entry.repo, null).code;
      if (TERMINAL_REVOKE_CODES.has(code)) {
        this.retrying.delete(key);
        this.log({ ...audit, outcome: 'revoke-failed', code, retry: 'dropped' });
        return true;
      }
      if (p.attempts >= MAX_REVOKE_ATTEMPTS) {
        this.retrying.delete(key);
        this.log({ ...audit, outcome: 'revoke-failed', code, retry: 'next-start' });
        return false;
      }
      p.nextAt = this.now() + Math.min(REVOKE_RETRY_BASE_MS * 2 ** (p.attempts - 1), REVOKE_RETRY_MAX_MS);
      this.retrying.set(key, p);
      this.log({ ...audit, outcome: 'revoke-failed', code, retry: 'scheduled' });
      return false;
    } finally {
      p.inFlight = false;
    }
  }

  /** Retry failed revokes that are due; drop the ones that expired. */
  private async retryDue(now: number): Promise<void> {
    const done: string[] = [];
    await Promise.all(
      [...this.retrying].map(async ([k, p]) => {
        if (p.inFlight) return;
        if (p.entry.expiresAt <= now) {
          this.retrying.delete(k);
          this.log({ ...auditOf(p.entry, p.cause), outcome: 'expired' });
          done.push(k);
        } else if (p.nextAt <= now && (await this.attempt(k, p))) done.push(k);
      })
    );
    await this.unjournal(done);
  }

  /** A record left behind is revoked (or found expired) at the next start. */
  private async unjournal(keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    try {
      await this.deps.journal.remove(keys);
    } catch {
      /* retried at the next start */
    }
  }

  private changed(workspaceId: string): void {
    try {
      this.deps.onTokensChanged?.(workspaceId);
    } catch {
      /* a listener never fails a request */
    }
  }

  private log(e: TokenBrokerLogEntry): void {
    try {
      this.deps.log?.(e);
    } catch {
      /* logging never fails a request */
    }
  }
}
