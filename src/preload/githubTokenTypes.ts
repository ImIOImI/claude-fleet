// github:* IPC payloads (Settings → Account client secret, the workspace form's
// GitHub access, the rail). Main imports them, the renderer via FleetApi. The
// client secret and tokens never appear here.

export type GithubAccessLevel = 'read' | 'write' | 'write-prs';
export const GITHUB_ACCESS_LEVELS: readonly GithubAccessLevel[] = ['read', 'write', 'write-prs'];
export const DEFAULT_GITHUB_ACCESS_LEVEL: GithubAccessLevel = 'write';
export const MAX_GITHUB_REPOSITORIES = 100;

/** Manifest `githubAccess` (kind 'container' only). */
export interface GithubAccess {
  /** `owner/repo`, lowercased, deduped, 1–100. */
  repositories: string[];
  level: GithubAccessLevel;
}

export type GithubReadinessReason = 'ready' | 'no-client-id' | 'not-app-client-id' | 'no-vault' | 'no-secret' | 'signed-out' | 'not-expiring' | 'unavailable';

/** github:readiness: whether workspaces can get tokens now, and as whom. */
export interface GithubReadiness {
  ok: boolean;
  reason: GithubReadinessReason;
  /** The signed-in GitHub login tokens act as. */
  login: string | null;
  /** What to do when not ok. */
  message: string | null;
}

/** github:clientSecretStatus. Never the secret. */
export interface GithubClientSecretStatus {
  saved: boolean;
  /** Saved for the client ID in use now. */
  forCurrentClientId: boolean;
}

/** github:workspaceAccess: null when the workspace has no GitHub access. */
export interface GithubWorkspaceAccessView {
  repositories: string[];
  level: GithubAccessLevel;
  /** Tokens minted for this workspace in the last hour (this app run). */
  issuedLastHour: number;
  /** Epoch ms of the last token minted for this workspace (this app run). */
  lastUsedAt: number | null;
  /** Tokens issued and not yet revoked or expired. */
  outstanding: number;
}

/** Push `github:changed`: one workspace's access or tokens, or readiness for all. */
export type GithubChange = { cause: 'access' | 'tokens'; workspaceId: string } | { cause: 'readiness' };

const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const REPO = /^[A-Za-z0-9_.-]{1,100}$/;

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

/** Validates renderer input for github:setWorkspaceAccess; throws a user-facing message. */
export function validateGithubAccess(raw: unknown): GithubAccess {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('GitHub access must be an object');
  const { repositories, level } = raw as Record<string, unknown>;
  if (typeof level !== 'string' || !(GITHUB_ACCESS_LEVELS as readonly string[]).includes(level)) {
    throw new Error('GitHub access level must be read, write or write-prs');
  }
  if (!Array.isArray(repositories)) throw new Error('GitHub repositories must be a list');
  const out: string[] = [];
  for (const r of repositories) {
    if (typeof r === 'string' && /\*/.test(r)) throw new Error(`Wildcards aren't allowed: list each repository (${r.slice(0, 120)})`);
    const p = parseGithubRepo(r);
    if (!p) throw new Error(`Not an owner/repo: ${String(r).slice(0, 120)}`);
    if (!out.includes(p)) out.push(p);
  }
  if (out.length === 0 || out.length > MAX_GITHUB_REPOSITORIES) {
    throw new Error(`List 1 to ${MAX_GITHUB_REPOSITORIES} repositories`);
  }
  return { repositories: out, level: level as GithubAccessLevel };
}

/** A stored manifest value; anything invalid reads as no access. */
export function sanitizeGithubAccess(raw: unknown): GithubAccess | undefined {
  try {
    return validateGithubAccess(raw);
  } catch {
    return undefined;
  }
}
