// github:* IPC payloads (Settings → Account client secret, the workspace form's
// GitHub access rules, access requests, the rail) and the pure rule matching
// main and the renderer share. The client secret and tokens never appear here.
import { ACCESS_GRANT_DURATIONS, type AccessGrantDuration } from './accessRequests.js';

/** `write-ci` is opt-in only: never a default and never inferred from a command. */
export type GithubAccessLevel = 'read' | 'write' | 'write-prs' | 'write-ci';
export const GITHUB_ACCESS_LEVELS: readonly GithubAccessLevel[] = ['read', 'write', 'write-prs', 'write-ci'];
export const DEFAULT_GITHUB_ACCESS_LEVEL: GithubAccessLevel = 'write';
export const MAX_GITHUB_RULES = 100;

/** What happens when an agent needs a repository no rule covers. */
export type GithubRequestPolicy = 'ask' | 'deny' | 'allow-read';
export const GITHUB_REQUEST_POLICIES: readonly GithubRequestPolicy[] = ['ask', 'deny', 'allow-read'];
export const DEFAULT_GITHUB_REQUEST_POLICY: GithubRequestPolicy = 'ask';

/** What GitHub says a repository is. `internal` follows a rule's Private toggle. */
export type RepoVisibility = 'public' | 'private' | 'internal';

/**
 * One row of a workspace's GitHub access. The first live rule whose pattern
 * matches the repository and whose toggle for its visibility is on wins and
 * supplies the level.
 */
export interface GithubRule {
  /** `owner/repo`, `owner/*` or `owner/prefix*`, lowercased. */
  pattern: string;
  public: boolean;
  /** Private and internal repositories. */
  private: boolean;
  level: GithubAccessLevel;
  /** Epoch ms; null is permanent ("always"). */
  expiresAt: number | null;
  /** Temporary rows from an approved access request: id for revoke, when, and by which GitHub login. */
  id?: string;
  grantedAt?: number;
  login?: string | null;
}

/**
 * How long a workspace GitHub token lives before the host revokes it, and the
 * longest an agent may ask for without the user approving it
 * (`CLAUDE_FLEET_GH_TOKEN_MINUTES`). Config `githubTokens` (global) and the
 * manifest `githubTokenLifetime` (per workspace) each hold a partial override.
 */
export interface GithubTokenLifetime {
  minutes: number;
  agentMaxMinutes: number;
}
export type GithubTokenLifetimeOverride = Partial<GithubTokenLifetime>;

/** github:tokenLifetime / github:workspaceTokenLifetime. */
export interface GithubTokenLifetimeView {
  global: GithubTokenLifetimeOverride;
  /** The workspace's own override (workspace view only). */
  workspace?: GithubTokenLifetimeOverride;
  /** What tokens are issued with now. */
  effective: GithubTokenLifetime;
}

export const DEFAULT_GITHUB_TOKEN_MINUTES = 15;
export const DEFAULT_GITHUB_AGENT_MAX_MINUTES = 120;
export const MIN_GITHUB_TOKEN_MINUTES = 1;
/** GitHub user tokens last 8 h, so no lifetime can be longer. */
export const MAX_GITHUB_TOKEN_MINUTES = 480;

const lifetimeKeys = ['minutes', 'agentMaxMinutes'] as const;

/** A whole-minute override; throws a message fit for the form. */
export function validateGithubTokenLifetime(raw: unknown): GithubTokenLifetimeOverride {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Token lifetime must be an object');
  const out: GithubTokenLifetimeOverride = {};
  for (const k of lifetimeKeys) {
    const v = (raw as Record<string, unknown>)[k];
    if (v === undefined || v === null) continue;
    if (typeof v !== 'number' || !Number.isInteger(v)) throw new Error('Token lifetimes are whole minutes');
    if (v < MIN_GITHUB_TOKEN_MINUTES || v > MAX_GITHUB_TOKEN_MINUTES) {
      throw new Error(`Token lifetimes are ${MIN_GITHUB_TOKEN_MINUTES}–${MAX_GITHUB_TOKEN_MINUTES} minutes`);
    }
    out[k] = v;
  }
  if (out.minutes !== undefined && out.agentMaxMinutes !== undefined && out.agentMaxMinutes < out.minutes) {
    throw new Error("The agent maximum can't be shorter than the token lifetime");
  }
  return out;
}

/** A stored override; anything invalid or empty reads as none. */
export function sanitizeGithubTokenLifetime(raw: unknown): GithubTokenLifetimeOverride | undefined {
  try {
    const v = validateGithubTokenLifetime(raw);
    return Object.keys(v).length ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Each value from the workspace, else the global setting, else the default; the maximum is never below the lifetime. */
export function resolveGithubTokenLifetime(
  global: GithubTokenLifetimeOverride | undefined,
  workspace: GithubTokenLifetimeOverride | undefined
): GithubTokenLifetime {
  const minutes = workspace?.minutes ?? global?.minutes ?? DEFAULT_GITHUB_TOKEN_MINUTES;
  const max = workspace?.agentMaxMinutes ?? global?.agentMaxMinutes ?? DEFAULT_GITHUB_AGENT_MAX_MINUTES;
  return { minutes, agentMaxMinutes: Math.max(max, minutes) };
}

/** `CLAUDE_FLEET_GH_TOKEN_MINUTES` as sent by the helper: whole minutes ≥ 1, capped at 480; null when absent or unreadable. */
export function parseRequestedTokenMinutes(v: unknown): number | null {
  const s = typeof v === 'number' ? String(v) : typeof v === 'string' ? v.trim() : '';
  if (!/^\d{1,6}$/.test(s)) return null;
  const n = Number(s);
  return n < MIN_GITHUB_TOKEN_MINUTES ? null : Math.min(n, MAX_GITHUB_TOKEN_MINUTES);
}

/** Manifest `githubAccess` (kind 'container' only). */
export interface GithubAccess {
  /** In match order; temporary rows first. Empty only with a non-default `requests` or while a temporary row is live. */
  rules: GithubRule[];
  /** Absent means 'ask'. */
  requests?: GithubRequestPolicy;
}

export type GithubGrantDuration = AccessGrantDuration;
export const GITHUB_GRANT_DURATIONS = ACCESS_GRANT_DURATIONS;
export const DEFAULT_GITHUB_GRANT_DURATION: GithubGrantDuration = '1h';

/** The toggles a rule needs to cover a repository of this visibility. */
export interface GithubToggles {
  public: boolean;
  private: boolean;
}

/** github:accessRequests: one pending agent request, as the popup shows it. */
export interface GithubAccessRequestView {
  id: string;
  workspaceId: string;
  workspaceName: string;
  /** The tab whose agent asked, when known. */
  tabName: string | null;
  repo: string;
  /** e.g. `git push`, `gh pr create`, `request_github_access`. */
  op: string;
  /** Null when it couldn't be checked. */
  visibility: RepoVisibility | null;
  level: GithubAccessLevel;
  reason: string | null;
  createdAt: number;
  /** When the waiting command gives up. */
  timeoutAt: number;
  /** The toggles an `owner/*` approval gets: only the repo's visibility when a rule's toggle left it out, else both. */
  ownerScope: GithubToggles;
  /** 'lifetime': the repo is covered and only a token longer than the agent maximum is asked for. Absent: an access request. */
  kind?: 'lifetime';
  /** The token lifetime asked for, when it is longer than the workspace's agent maximum. */
  lifetime?: { minutes: number; maxMinutes: number };
}

/** github:answerAccessRequest. */
export type GithubAccessAnswer =
  | { allow: false }
  | { allow: true; duration: GithubGrantDuration; level: GithubAccessLevel; scope: 'repo' | 'owner' }
  /** Approves a `kind: 'lifetime'` request: one token of the asked length. */
  | { allow: true; lifetime: true };

export type GithubReadinessReason = 'ready' | 'no-client-id' | 'not-app-client-id' | 'no-vault' | 'no-secret' | 'signed-out' | 'not-expiring' | 'unavailable';

/** github:readiness: whether workspaces can get tokens now, and as whom. */
export interface GithubReadiness {
  ok: boolean;
  reason: GithubReadinessReason;
  /** The signed-in GitHub login tokens act as. */
  login: string | null;
  /** What to do when not ok. */
  message: string | null;
  /** Present when ready and an installation lacks permissions the rules need (cached; warns, never blocks). */
  permissionWarnings?: GithubPermissionWarning[];
}

/** An App installation missing repository permissions that `level` rules on its account need. */
export interface GithubPermissionWarning {
  /** The installation's account login. */
  account: string;
  /** The highest live rule level for that account. */
  level: GithubAccessLevel;
  missing: Array<{ permission: string; level: 'read' | 'write' }>;
  /** Names the account, the missing permissions and the fix. */
  message: string;
}

/** github:clientSecretStatus. Never the secret. */
export interface GithubClientSecretStatus {
  saved: boolean;
  /** Saved for the client ID in use now. */
  forCurrentClientId: boolean;
}

/** github:workspaceAccess: null when the workspace isn't a container. */
export interface GithubWorkspaceAccessView {
  /** Live rules only, in match order. */
  rules: GithubRule[];
  requests: GithubRequestPolicy;
  /** Tokens minted for this workspace in the last hour (this app run). */
  issuedLastHour: number;
  /** Epoch ms of the last token minted for this workspace (this app run). */
  lastUsedAt: number | null;
  /** Tokens issued and not yet revoked or expired. */
  outstanding: number;
}

/** github:ruleCoverage: the repositories the signed-in user can see that match one pattern. Names only. */
export type GithubRuleCoverage =
  | { ok: true; repos: Array<{ name: string; visibility: RepoVisibility }>; truncated: boolean; checkedAt: number }
  | { ok: false; message: string };

/** Push `github:changed`: one workspace's access or tokens, or readiness for all. */
export type GithubChange = { cause: 'access' | 'tokens'; workspaceId: string } | { cause: 'readiness' };

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}$/;
const NAME_PREFIX = /^[A-Za-z0-9_.-]{1,99}$/;

/** `owner/repo` (an optional `.git` dropped), lowercased; null when it isn't one. */
export function parseGithubRepo(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().replace(/\.git$/i, '');
  const i = s.indexOf('/');
  if (i < 0 || s.indexOf('/', i + 1) >= 0) return null;
  const owner = s.slice(0, i);
  const repo = s.slice(i + 1);
  if (!OWNER.test(owner) || !REPO.test(repo) || repo === '.' || repo === '..') return null;
  return `${owner}/${repo}`.toLowerCase();
}

/**
 * A repository pattern, lowercased: `owner/repo`, `owner/*` or `owner/prefix*`.
 * `*` only as the whole name or its last character; never in the owner.
 */
export function parseGithubPattern(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s.includes('*')) return parseGithubRepo(s);
  const i = s.indexOf('/');
  if (i < 0 || s.indexOf('/', i + 1) >= 0) return null;
  const owner = s.slice(0, i);
  const name = s.slice(i + 1);
  if (!OWNER.test(owner) || !name.endsWith('*')) return null;
  const prefix = name.slice(0, -1);
  if (prefix !== '' && !NAME_PREFIX.test(prefix)) return null;
  return `${owner}/${prefix}*`.toLowerCase();
}

/** Name match only. */
export function githubPatternMatches(pattern: string, repo: string): boolean {
  const p = parseGithubPattern(pattern);
  const r = parseGithubRepo(repo);
  if (!p || !r) return false;
  if (!p.endsWith('*')) return p === r;
  return r.startsWith(p.slice(0, -1)) && r.indexOf('/') === p.indexOf('/');
}

export function isWildcardPattern(pattern: string): boolean {
  return pattern.endsWith('*');
}

const LEVEL_RANK: Record<GithubAccessLevel, number> = { read: 0, write: 1, 'write-prs': 2, 'write-ci': 3 };

export function githubLevelRank(level: GithubAccessLevel): number {
  return LEVEL_RANK[level];
}

/** Whether a rule's toggles let in a repository of this visibility. */
export function togglesAllow(t: GithubToggles, vis: RepoVisibility): boolean {
  return vis === 'public' ? t.public : t.private;
}

export function liveRules(access: GithubAccess | undefined | null, now: number): GithubRule[] {
  return (access?.rules ?? []).filter((r) => r.expiresAt === null || r.expiresAt > now);
}

/**
 * The first live rule matching `repo` with its visibility toggled on, or null.
 * 'unknown': deciding needs the visibility (a one-toggle rule matches the name
 * before any rule with both toggles on), and `vis` is null.
 */
export function matchRule(access: GithubAccess | undefined | null, repo: string, now: number, vis: RepoVisibility | null): GithubRule | null | 'unknown' {
  for (const r of liveRules(access, now)) {
    if (!githubPatternMatches(r.pattern, repo)) continue;
    if (r.public && r.private) return r;
    if (vis === null) return 'unknown';
    if (togglesAllow(r, vis)) return r;
  }
  return null;
}

/** Whether deciding `repo` needs its visibility. */
export function needsVisibility(access: GithubAccess | undefined | null, repo: string, now: number): boolean {
  return matchRule(access, repo, now, null) === 'unknown';
}

/** Whether any live rule's pattern names `repo`, whatever its toggles. */
export function patternNames(access: GithubAccess | undefined | null, repo: string, now: number): boolean {
  return liveRules(access, now).some((r) => githubPatternMatches(r.pattern, repo));
}

/**
 * A rule names `repo` but none allows it at `vis` (or `vis` is unknown and a one-toggle rule names it first):
 * the user left it out on purpose, so Allow read never applies.
 */
export function toggleExcluded(access: GithubAccess | undefined | null, repo: string, now: number, vis: RepoVisibility | null): boolean {
  const r = matchRule(access, repo, now, vis);
  return (r === null || r === 'unknown') && patternNames(access, repo, now);
}

/** The level the first matching rule gives, else read under allow-read when no rule's pattern names `repo`, else null. */
export function effectiveLevel(access: GithubAccess | undefined | null, repo: string, now: number, vis: RepoVisibility | null = null): GithubAccessLevel | null {
  const r = matchRule(access, repo, now, vis);
  if (r && r !== 'unknown') return r.level;
  return access?.requests === 'allow-read' && !patternNames(access, repo, now) ? 'read' : null;
}

/** The first live rule whose name matches `repo` but whose toggles leave its visibility out, when no rule covers it. */
export function visibilityMismatch(access: GithubAccess | undefined | null, repo: string, now: number, vis: RepoVisibility | null): GithubRule | null {
  if (vis === null) return null;
  const hit = matchRule(access, repo, now, vis);
  if (hit && hit !== 'unknown') return null;
  return liveRules(access, now).find((r) => githubPatternMatches(r.pattern, repo) && !togglesAllow(r, vis)) ?? null;
}

export const PATTERN_RULE = 'Use owner/repo, owner/* or owner/prefix-*; * only at the end of the name, never in the owner';

const isLevel = (v: unknown): v is GithubAccessLevel => typeof v === 'string' && (GITHUB_ACCESS_LEVELS as readonly string[]).includes(v);

/** One rule from renderer input or the manifest; throws a user-facing message. */
export function validateGithubRule(raw: unknown): GithubRule {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const pattern = parseGithubPattern(o.pattern);
  if (!pattern) throw new Error(`${PATTERN_RULE}: ${String(o.pattern ?? '').slice(0, 120)}`);
  if (typeof o.public !== 'boolean' || typeof o.private !== 'boolean') throw new Error(`Public and Private must be on or off for ${pattern}`);
  if (!o.public && !o.private) throw new Error(`Turn on Public or Private for ${pattern}`);
  if (!isLevel(o.level)) throw new Error('GitHub access level must be read, write, write-prs or write-ci');
  const expiresAt = o.expiresAt === undefined ? null : o.expiresAt;
  if (expiresAt !== null && (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt))) throw new Error(`Bad expiry for ${pattern}`);
  const rule: GithubRule = { pattern, public: o.public, private: o.private, level: o.level, expiresAt };
  if (typeof o.id === 'string' && /^[\w-]{1,64}$/.test(o.id)) rule.id = o.id;
  if (typeof o.grantedAt === 'number' && Number.isFinite(o.grantedAt)) rule.grantedAt = o.grantedAt;
  if (typeof o.login === 'string' || o.login === null) rule.login = (o.login as string | null)?.slice(0, 64) ?? null;
  return rule;
}

/** Validates renderer input for github:setWorkspaceAccess; throws a user-facing message. */
export function validateGithubAccess(raw: unknown): GithubAccess {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('GitHub access must be an object');
  const { rules, requests } = raw as Record<string, unknown>;
  if (requests !== undefined && (typeof requests !== 'string' || !(GITHUB_REQUEST_POLICIES as readonly string[]).includes(requests))) {
    throw new Error('GitHub access requests must be ask, deny or allow-read');
  }
  if (!Array.isArray(rules)) throw new Error('GitHub access rules must be a list');
  if (rules.length > MAX_GITHUB_RULES) throw new Error(`At most ${MAX_GITHUB_RULES} rules`);
  const out = rules.map(validateGithubRule);
  const policy = (requests ?? DEFAULT_GITHUB_REQUEST_POLICY) as GithubRequestPolicy;
  if (out.length === 0 && policy === DEFAULT_GITHUB_REQUEST_POLICY) throw new Error('Add a rule, or pick Deny or Allow read');
  return { rules: out, ...(policy === DEFAULT_GITHUB_REQUEST_POLICY ? {} : { requests: policy }) };
}

/**
 * A stored manifest value; anything invalid reads as no access. Migrates the
 * `{ repositories, level }` shape: a string entry is both toggles on, a
 * `{ pattern, visibility }` entry maps any/public/private to the toggles, and
 * the old workspace level goes to every rule.
 */
export function sanitizeGithubAccess(raw: unknown): GithubAccess | undefined {
  try {
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray((raw as { repositories?: unknown }).repositories)) {
      const old = raw as { repositories: unknown[]; level?: unknown; requests?: unknown };
      const level = isLevel(old.level) ? old.level : DEFAULT_GITHUB_ACCESS_LEVEL;
      const rules = old.repositories.map((e) => {
        const o = (typeof e === 'string' ? { pattern: e } : (e ?? {})) as { pattern?: unknown; visibility?: unknown };
        const v = o.visibility ?? 'any';
        return { pattern: o.pattern, public: v === 'any' || v === 'public', private: v === 'any' || v === 'private', level, expiresAt: null };
      });
      const seen = new Set<string>();
      const unique = rules.filter((x) => {
        const k = `${String(x.pattern).trim().replace(/\.git$/i, '').toLowerCase()}\n${x.public}\n${x.private}`;
        return seen.has(k) ? false : (seen.add(k), true);
      });
      return validateGithubAccess({ rules: unique, requests: old.requests });
    }
    return validateGithubAccess(raw);
  } catch {
    return undefined;
  }
}
