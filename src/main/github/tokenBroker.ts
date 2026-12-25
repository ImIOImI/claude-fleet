// Answers `fleet/githubToken` and `fleet/githubRevoke` for a container
// workspace: authorize the repo against the manifest at call time, scope the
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
import { parseGithubRepo, type GithubAccess, type GithubAccessLevel } from '../../preload/githubTokenTypes.js';
import type { Permissions } from '../../host/appToken.js';
import type { UserMinter, UserSourceResult } from './userSource.js';
import type { JournalEntry, TokenJournal } from './tokenJournal.js';

export const GITHUB_TOKEN_METHOD = 'fleet/githubToken';
export const GITHUB_REVOKE_METHOD = 'fleet/githubRevoke';
/** The host's own operation timeout: anything still outstanding after it is revoked. */
export const SWEEP_AFTER_MS = 15 * 60_000;
const HOUR_MS = 60 * 60_000;
/** A failed revoke is retried on the sweep tick after this, doubling up to REVOKE_RETRY_MAX_MS. */
export const REVOKE_RETRY_BASE_MS = 60_000;
export const REVOKE_RETRY_MAX_MS = 15 * 60_000;
/** Attempts per run; after the last one the journal record waits for the next start. */
export const MAX_REVOKE_ATTEMPTS = 8;
const MAX_TOKEN_CHARS = 512;

export const MSG_NOT_CONTAINER = 'claude-fleet: GitHub access is only available in container workspaces.';
export const MSG_NOT_JOURNALED = "claude-fleet: the GitHub token couldn't be saved for revocation (secret storage failed), so it was revoked. Retry.";
export const MSG_ACCESS_CHANGED = "claude-fleet: this workspace's GitHub access changed during the request. Retry.";
export const msgNotInList = (repo: string): string =>
  `claude-fleet: ${repo} isn't in this workspace's GitHub access. Add it under Edit workspace → GitHub access.`;
export const msgNotReady = (message: string): string => `claude-fleet: ${message}`;
export const msgNoAccess = (repo: string, login: string): string =>
  `claude-fleet: the GitHub App isn't installed on ${repo.slice(0, repo.indexOf('/'))}, or ${login} doesn't have access to ${repo}.`;
export const msgUnauthorized = (repo: string): string =>
  `claude-fleet: GitHub refused the client secret or your sign-in (401) for ${repo}. Check the client secret in Settings → Account, or sign in again.`;
export const msgRefused = (repo: string, status: number): string => `claude-fleet: GitHub refused a token for ${repo}: ${status}.`;

/** D211: the level is a ceiling; each token asks for exactly this. */
export function levelPermissions(level: GithubAccessLevel): Permissions {
  const read: Permissions = { contents: 'read', issues: 'read', metadata: 'read', pull_requests: 'read' };
  if (level === 'read') return read;
  if (level === 'write') return { ...read, contents: 'write' };
  return { ...read, contents: 'write', pull_requests: 'write', issues: 'write', checks: 'read', actions: 'read', statuses: 'read' };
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
  level?: GithubAccessLevel;
  issuedAt?: number;
  revokedAt?: number;
  expiresAt?: number;
  /** Why a revoke ran. */
  cause?: RevokeCause;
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
}

interface Outstanding extends JournalEntry {
  revoke: () => Promise<void>;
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

function refusal(err: unknown, repo: string, login: string | null): { message: string; code: string; refused: boolean } {
  const e = err as { name?: unknown; githubStatus?: unknown };
  const gs = typeof e?.githubStatus === 'number' ? e.githubStatus : null;
  if (gs === 401) return { message: msgUnauthorized(repo), code: '401', refused: true };
  if (gs !== null && [403, 404, 422].includes(gs)) {
    return { message: login && repo.includes('/') ? msgNoAccess(repo, login) : msgRefused(repo, gs), code: String(gs), refused: true };
  }
  const code = gs !== null ? String(gs) : typeof e?.name === 'string' ? e.name.slice(0, 64) : 'Error';
  // Only GithubScopeError's own message is known token-free.
  const detail = e?.name === 'GithubScopeError' && err instanceof Error ? err.message.slice(0, 160) : 'unexpected error';
  return { message: `claude-fleet: GitHub error for ${repo}: ${detail}.`, code, refused: false };
}

export type RevokeCause = 'op-end' | 'sweep' | 'access' | 'workspace-removed' | 'access-changed-mid-mint' | 'sign-out' | 'sign-in' | 'sign-in-revoked' | 'client-secret' | 'client-id' | 'undelivered' | 'not-journaled' | 'restart';

export class GithubTokenBroker {
  private readonly outstanding = new Map<string, Outstanding>();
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

  /** `callerId` is the listener's workspace; `params` is the untrusted request body. */
  async token(callerId: string, params: unknown): Promise<GithubTokenReply> {
    const raw = (params as { repo?: unknown } | null)?.repo;
    const repo = parseGithubRepo(raw);
    // Echoed into the refusal and the log: bounded, and anything token-shaped masked.
    const shown = (repo ?? String(raw ?? '').replace(/[^\w./-]/g, '?').slice(0, 140)).replace(/\bgh[a-z]_\w+/gi, 'gh?_…');
    const wsEpochAt = (): number => this.wsEpoch.get(callerId) ?? 0;
    let login: string | null = null;
    try {
      const startGlobal = this.epoch;
      const startWs = wsEpochAt();
      const { minter, level } = await this.authorize(callerId, repo, shown);
      login = minter.login;
      let t: { token: string; clientId: string; expiresAt: number; revoke: () => Promise<void> };
      try {
        t = await minter.mint(repo!, levelPermissions(level));
      } catch (err) {
        const r = refusal(err, shown, login);
        this.log({ workspaceId: callerId, repo: shown, outcome: r.refused ? 'refused' : 'error', code: r.code, login, level });
        throw new GithubTokenError(r.message);
      }
      const issuedAt = this.now();
      const key = sha256(t.token);
      const entry: JournalEntry = { token: t.token, clientId: t.clientId, workspaceId: callerId, repo: repo!, level, login, issuedAt, expiresAt: t.expiresAt };
      this.outstanding.set(key, { ...entry, revoke: t.revoke });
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
            const now = await this.authorize(callerId, repo, shown);
            still = now.level === level && now.minter.login === login;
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
      this.log({ workspaceId: callerId, repo: repo!, outcome: 'issued', login, level, issuedAt, expiresAt: t.expiresAt });
      this.changed(callerId);
      return { token: t.token, expiresAt: new Date(t.expiresAt).toISOString() };
    } catch (err) {
      if (err instanceof GithubTokenError) throw err;
      const r = refusal(err, shown, login);
      this.log({ workspaceId: callerId, repo: shown, outcome: 'error', code: r.code, ...(login ? { login } : {}) });
      throw new GithubTokenError(r.message);
    }
  }

  /** Throws the refusal for a caller that may not have a token for `repo` now. */
  private async authorize(callerId: string, repo: string | null, shown: string): Promise<{ minter: UserMinter; level: GithubAccessLevel }> {
    const refuse = (message: string, code: string): never => {
      this.log({ workspaceId: callerId, repo: shown, outcome: 'refused', code });
      throw new GithubTokenError(message);
    };
    const ws = await this.deps.readWorkspace(callerId);
    if (!ws || ws.kind !== 'container') return refuse(MSG_NOT_CONTAINER, 'not-container');
    const src = await this.deps.source();
    if (!src.ok) return refuse(msgNotReady(src.message), src.reason);
    const access = ws.githubAccess;
    if (!repo || !access || !access.repositories.includes(repo)) return refuse(msgNotInList(shown), 'not-in-list');
    return { minter: src.minter, level: access.level };
  }

  /** Revoke `params.token` if this workspace was issued it and it's outstanding. */
  async revokeToken(callerId: string, params: unknown): Promise<{ revoked: boolean }> {
    const token = (params as { token?: unknown } | null)?.token;
    if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_CHARS) return { revoked: false };
    const key = sha256(token);
    const e = this.outstanding.get(key);
    if (!e || e.workspaceId !== callerId) return { revoked: false };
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
      } else if (now - e.issuedAt >= SWEEP_AFTER_MS) due.push(k);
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

  /** The workspace's access changed: revoke tokens it no longer covers (all, if the level changed or access was removed). */
  accessChanged(workspaceId: string, next: GithubAccess | undefined, prev: GithubAccess | undefined): Promise<void> {
    this.wsEpoch.set(workspaceId, (this.wsEpoch.get(workspaceId) ?? 0) + 1);
    const keep = next && prev && next.level === prev.level ? new Set(next.repositories) : null;
    return this.revokeEntries(this.keysWhere((e) => e.workspaceId === workspaceId && !keep?.has(e.repo)), 'revoked', 'access');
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
    for (const [k] of entries) this.outstanding.delete(k);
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
