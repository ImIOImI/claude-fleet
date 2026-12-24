// Answers `fleet/githubToken` and `fleet/githubRevoke` for a container
// workspace: authorize the repo against the manifest at call time, mint one
// single-repo App token at the workspace's level, and revoke it when the
// operation ends, its access changes, or 15 minutes pass. Spec:
// 2026-12-23-workspace-github-tokens-design.md (D207–D218).
//
// An outstanding token is held in memory only, keyed by its SHA-256, because
// revoking it needs the token itself; it is never logged, persisted or returned
// anywhere but to the workspace it was minted for.

import { createHash } from 'node:crypto';
import { parseGithubRepo, type GithubAccess, type GithubAccessLevel } from '../../preload/githubTokenTypes.js';
import type { Permissions } from '../../host/appToken.js';

export const GITHUB_TOKEN_METHOD = 'fleet/githubToken';
export const GITHUB_REVOKE_METHOD = 'fleet/githubRevoke';
/** The host's own operation timeout: anything still outstanding after it is revoked. */
export const SWEEP_AFTER_MS = 15 * 60_000;
const HOUR_MS = 60 * 60_000;
const MAX_TOKEN_CHARS = 512;

export const MSG_NOT_CONFIGURED = "claude-fleet: GitHub App isn't set up. Add it in Settings → Account → GitHub App.";
export const MSG_NOT_CONTAINER = 'claude-fleet: GitHub access is only available in container workspaces.';
export const MSG_ACCESS_CHANGED = "claude-fleet: this workspace's GitHub access changed during the request. Retry.";
export const msgNotInList = (repo: string): string =>
  `claude-fleet: ${repo} isn't in this workspace's GitHub access. Add it under Edit workspace → GitHub access.`;
export const msgNotInstalled = (owner: string): string => `claude-fleet: the GitHub App isn't installed on ${owner}.`;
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

export interface GithubMinter {
  mint(repo: string, permissions: Permissions): Promise<{ token: string; expiresAt: number }>;
}

export interface TokenBrokerLogEntry {
  workspaceId: string;
  repo: string;
  outcome: 'issued' | 'refused' | 'error' | 'revoked' | 'swept' | 'revoke-failed';
  /** GitHub's status or an error name; never a token. */
  code?: string;
}

export interface TokenBrokerDeps {
  readWorkspace: (id: string) => Promise<TokenBrokerWorkspace | null>;
  /** null: the App isn't configured. */
  minter: () => GithubMinter | null | Promise<GithubMinter | null>;
  revoke: (token: string) => Promise<boolean>;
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

interface Outstanding {
  workspaceId: string;
  repo: string;
  issuedAt: number;
  expiresAt: number;
  token: string;
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');

function refusal(err: unknown, repo: string): { message: string; code: string; refused: boolean } {
  const e = err as { name?: unknown; owner?: unknown; githubStatus?: unknown; status?: unknown; message?: unknown };
  if (e?.name === 'GithubAppNotInstalledError' && typeof e.owner === 'string') {
    return { message: msgNotInstalled(e.owner), code: 'not-installed', refused: true };
  }
  const gs = typeof e?.githubStatus === 'number' ? e.githubStatus : null;
  if (gs !== null && [401, 403, 404, 422].includes(gs)) return { message: msgRefused(repo, gs), code: String(gs), refused: true };
  // AppTokenError messages carry no token, key or JWT (appToken.test.ts).
  const detail = e?.name === 'AppTokenError' && typeof e.message === 'string' ? e.message.split('\n')[0].slice(0, 160) : 'unexpected error';
  const code = gs !== null ? String(gs) : typeof e?.name === 'string' ? e.name.slice(0, 64) : 'Error';
  return { message: `claude-fleet: GitHub error for ${repo}: ${detail}.`, code, refused: false };
}

export class GithubTokenBroker {
  private readonly outstanding = new Map<string, Outstanding>();
  private readonly issued = new Map<string, number[]>();
  private readonly lastUsed = new Map<string, number>();
  /** Bumped when a workspace's access changes or it's removed (per id), or the App is cleared (global). */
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
    const epochAt = (): string => `${this.epoch}:${this.wsEpoch.get(callerId) ?? 0}`;
    try {
      const start = epochAt();
      const { minter, level } = await this.authorize(callerId, repo, shown);
      let t: { token: string; expiresAt: number };
      try {
        t = await minter.mint(repo!, levelPermissions(level));
      } catch (err) {
        const r = refusal(err, shown);
        this.log({ workspaceId: callerId, repo: shown, outcome: r.refused ? 'refused' : 'error', code: r.code });
        throw new GithubTokenError(r.message);
      }
      const issuedAt = this.now();
      this.outstanding.set(sha256(t.token), { workspaceId: callerId, repo: repo!, issuedAt, expiresAt: t.expiresAt, token: t.token });
      if (epochAt() !== start) {
        // Access changed or the App was cleared while minting: the revoke-all already ran without this token.
        let still = false;
        try {
          still = (await this.authorize(callerId, repo, shown)).level === level;
        } catch {
          /* refused now */
        }
        if (!still) {
          await this.revokeEntries([sha256(t.token)], 'revoked');
          throw new GithubTokenError(MSG_ACCESS_CHANGED);
        }
      }
      const list = (this.issued.get(callerId) ?? []).filter((ts) => issuedAt - ts < HOUR_MS);
      list.push(issuedAt);
      this.issued.set(callerId, list);
      this.lastUsed.set(callerId, issuedAt);
      this.log({ workspaceId: callerId, repo: repo!, outcome: 'issued' });
      this.changed(callerId);
      return { token: t.token, expiresAt: new Date(t.expiresAt).toISOString() };
    } catch (err) {
      if (err instanceof GithubTokenError) throw err;
      const r = refusal(err, shown);
      this.log({ workspaceId: callerId, repo: shown, outcome: 'error', code: r.code });
      throw new GithubTokenError(r.message);
    }
  }

  /** Throws the refusal for a caller that may not have a token for `repo` now. */
  private async authorize(callerId: string, repo: string | null, shown: string): Promise<{ minter: GithubMinter; level: GithubAccessLevel }> {
    const refuse = (message: string, code: string): never => {
      this.log({ workspaceId: callerId, repo: shown, outcome: 'refused', code });
      throw new GithubTokenError(message);
    };
    const ws = await this.deps.readWorkspace(callerId);
    if (!ws || ws.kind !== 'container') return refuse(MSG_NOT_CONTAINER, 'not-container');
    const minter = await this.deps.minter();
    if (!minter) return refuse(MSG_NOT_CONFIGURED, 'not-configured');
    const access = ws.githubAccess;
    if (!repo || !access || !access.repositories.includes(repo)) return refuse(msgNotInList(shown), 'not-in-list');
    return { minter, level: access.level };
  }

  /** Revoke `params.token` if this workspace was issued it and it's outstanding. */
  async revokeToken(callerId: string, params: unknown): Promise<{ revoked: boolean }> {
    const token = (params as { token?: unknown } | null)?.token;
    if (typeof token !== 'string' || !token || token.length > MAX_TOKEN_CHARS) return { revoked: false };
    const key = sha256(token);
    const e = this.outstanding.get(key);
    if (!e || e.workspaceId !== callerId) return { revoked: false };
    await this.revokeEntries([key], 'revoked');
    return { revoked: true };
  }

  /** Revoke what's been outstanding past SWEEP_AFTER_MS; drop what's expired. */
  async sweep(): Promise<void> {
    const now = this.now();
    const due: string[] = [];
    for (const [k, e] of this.outstanding) {
      if (e.expiresAt <= now) {
        this.outstanding.delete(k);
        this.changed(e.workspaceId);
      } else if (now - e.issuedAt >= SWEEP_AFTER_MS) due.push(k);
    }
    await this.revokeEntries(due, 'swept');
  }

  /** The workspace's access changed: revoke tokens it no longer covers (all, if the level changed or access was removed). */
  accessChanged(workspaceId: string, next: GithubAccess | undefined, prev: GithubAccess | undefined): Promise<void> {
    this.wsEpoch.set(workspaceId, (this.wsEpoch.get(workspaceId) ?? 0) + 1);
    const keep = next && prev && next.level === prev.level ? new Set(next.repositories) : null;
    return this.revokeEntries(this.keysWhere((e) => e.workspaceId === workspaceId && !keep?.has(e.repo)), 'revoked');
  }

  /** The workspace was removed. */
  forgetWorkspace(workspaceId: string): Promise<void> {
    this.wsEpoch.set(workspaceId, (this.wsEpoch.get(workspaceId) ?? 0) + 1);
    this.issued.delete(workspaceId);
    this.lastUsed.delete(workspaceId);
    return this.revokeEntries(this.keysWhere((e) => e.workspaceId === workspaceId), 'revoked');
  }

  /** The App was cleared. */
  revokeAll(): Promise<void> {
    this.epoch++;
    return this.revokeEntries([...this.outstanding.keys()], 'revoked');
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

  private async revokeEntries(keys: string[], outcome: 'revoked' | 'swept'): Promise<void> {
    const entries = keys.map((k) => [k, this.outstanding.get(k)] as const).filter((x): x is readonly [string, Outstanding] => !!x[1]);
    for (const [k] of entries) this.outstanding.delete(k);
    await Promise.all(
      entries.map(async ([, e]) => {
        try {
          await this.deps.revoke(e.token);
          this.log({ workspaceId: e.workspaceId, repo: e.repo, outcome });
        } catch (err) {
          // Still expires at GitHub's 1 h.
          this.log({ workspaceId: e.workspaceId, repo: e.repo, outcome: 'revoke-failed', code: refusal(err, e.repo).code });
        }
        this.changed(e.workspaceId);
      })
    );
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
