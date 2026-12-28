// Repo-scoped GitHub App user tokens: the signed-in user's base token narrowed
// to one repository with POST /applications/{client_id}/token/scoped, revoked
// one at a time with DELETE /applications/{client_id}/token. Both use Basic
// client_id:client_secret. Refreshing would invalidate the base token, so per-op
// tokens are only ever minted by scoping.

import type { Permissions } from '../../host/appToken.js';
import { DEFAULT_LOADOUTS_REPO } from '../../host/loadoutPins.js';

export const GITHUB_API = 'https://api.github.com';
const USER_AGENT = 'claude-fleet';
const TIMEOUT_MS = 30_000;
/** Read-only on the desktop too (D168). */
export const DESKTOP_READ_ONLY_REPOS: readonly string[] = [DEFAULT_LOADOUTS_REPO.toLowerCase()];

export interface GithubAppCredentials {
  clientId: string;
  clientSecret: string;
}

export interface UserTokenHttp {
  apiBase?: string;
  fetch?: typeof fetch;
}

const MAX_GITHUB_MESSAGE_CHARS = 300;

/** A non-2xx from GitHub. Neither the message nor `githubMessage` carries a token or the secret. */
export class GithubScopeError extends Error {
  constructor(
    readonly githubStatus: number,
    what: string,
    /** GitHub's own error `message`, masked and bounded. */
    readonly githubMessage?: string
  ) {
    super(`GitHub answered ${githubStatus} to ${what}`);
    this.name = 'GithubScopeError';
  }
}

/** The JSON body's `message`, or undefined. `secrets` are masked wherever they appear. */
async function githubErrorMessage(res: Response, secrets: readonly string[]): Promise<string | undefined> {
  let raw: unknown;
  try {
    raw = ((await res.json()) as { message?: unknown } | null)?.message;
  } catch {
    return undefined;
  }
  if (typeof raw !== 'string') return undefined;
  let m = raw;
  for (const x of secrets) if (x) m = m.split(x).join('…');
  const clean = m
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\b(?:gh[a-z]_|github_pat_)\w+/gi, 'gh?_…')
    .trim()
    .slice(0, MAX_GITHUB_MESSAGE_CHARS);
  return clean || undefined;
}

/** Every key at read; `workflows` has no read level. */
export function clampToRead(p: Permissions): Permissions {
  return Object.fromEntries(Object.keys(p).filter((k) => k !== 'workflows').map((k) => [k, 'read'])) as Permissions;
}

function headers(c: GithubAppCredentials): Record<string, string> {
  return {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
    'Content-Type': 'application/json',
    Authorization: `Basic ${Buffer.from(`${c.clientId}:${c.clientSecret}`).toString('base64')}`
  };
}

const appPath = (clientId: string, suffix: string): string => `/applications/${encodeURIComponent(clientId)}/${suffix}`;

/** `repo` is `owner/name`; read-only repos are clamped to read. */
export async function scopeUserToken(
  c: GithubAppCredentials,
  o: { baseToken: string; repo: string; permissions: Permissions; readOnly?: readonly string[] } & UserTokenHttp
): Promise<{ token: string; expiresAt: number }> {
  const slash = o.repo.indexOf('/');
  const owner = o.repo.slice(0, slash);
  const name = o.repo.slice(slash + 1);
  const readOnly = (o.readOnly ?? DESKTOP_READ_ONLY_REPOS).map((r) => r.toLowerCase());
  const permissions = readOnly.includes(o.repo.toLowerCase()) ? clampToRead(o.permissions) : o.permissions;
  const res = await (o.fetch ?? fetch)(`${o.apiBase ?? GITHUB_API}${appPath(c.clientId, 'token/scoped')}`, {
    method: 'POST',
    headers: headers(c),
    body: JSON.stringify({ access_token: o.baseToken, target: owner, repositories: [name], permissions }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (res.status !== 200 && res.status !== 201) throw new GithubScopeError(res.status, 'the token scope request', await githubErrorMessage(res, [o.baseToken, c.clientSecret]));
  let j: { token?: unknown; expires_at?: unknown };
  try {
    j = (await res.json()) as typeof j;
  } catch {
    throw new GithubScopeError(res.status, 'the token scope request with a non-JSON body');
  }
  const exp = typeof j.expires_at === 'string' ? Date.parse(j.expires_at) : NaN;
  if (typeof j.token !== 'string' || !j.token || !Number.isFinite(exp)) throw new GithubScopeError(res.status, 'the token scope request without a token');
  return { token: j.token, expiresAt: exp };
}

/** Throws unless GitHub answers 204 (404 covers both an unknown token and wrong client credentials). */
export async function revokeUserToken(c: GithubAppCredentials, token: string, o: UserTokenHttp = {}): Promise<void> {
  const res = await (o.fetch ?? fetch)(`${o.apiBase ?? GITHUB_API}${appPath(c.clientId, 'token')}`, {
    method: 'DELETE',
    headers: headers(c),
    body: JSON.stringify({ access_token: token }),
    signal: AbortSignal.timeout(TIMEOUT_MS)
  });
  if (res.status !== 204) throw new GithubScopeError(res.status, 'the token revoke request');
}

/** Installations listed per page; GitHub's maximum. */
const INSTALLATIONS_PAGE = 100;
const MAX_INSTALLATION_PAGES = 10;

/**
 * The permissions the installation of this App on `owner` has accepted, read with the
 * signed-in user's base token (GET /user/installations lists only this App's installations
 * the user can see). Null when the App isn't installed on `owner` (#737).
 */
export async function fetchInstallationPermissions(baseToken: string, owner: string, o: UserTokenHttp = {}): Promise<Permissions | null> {
  const want = owner.toLowerCase();
  for (let page = 1; page <= MAX_INSTALLATION_PAGES; page++) {
    const res = await (o.fetch ?? fetch)(`${o.apiBase ?? GITHUB_API}/user/installations?per_page=${INSTALLATIONS_PAGE}&page=${page}`, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': USER_AGENT,
        Authorization: `Bearer ${baseToken}`
      },
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
    if (res.status !== 200) throw new GithubScopeError(res.status, 'the installation listing');
    let j: { installations?: unknown };
    try {
      j = (await res.json()) as typeof j;
    } catch {
      throw new GithubScopeError(res.status, 'the installation listing with a non-JSON body');
    }
    if (!Array.isArray(j.installations)) throw new GithubScopeError(res.status, 'the installation listing with an unexpected body');
    for (const i of j.installations as Array<{ account?: { login?: unknown }; permissions?: unknown }>) {
      if (typeof i?.account?.login !== 'string' || i.account.login.toLowerCase() !== want) continue;
      const perms = i.permissions && typeof i.permissions === 'object' ? (i.permissions as Record<string, unknown>) : {};
      return Object.fromEntries(Object.entries(perms).filter(([, v]) => v === 'read' || v === 'write')) as Permissions;
    }
    if (j.installations.length < INSTALLATIONS_PAGE) return null;
  }
  return null;
}

/** What `requested` asks for that `granted` lacks; write covers read. */
export function missingPermissions(requested: Permissions, granted: Permissions): Permissions {
  return Object.fromEntries(
    Object.entries(requested).filter(([k, v]) => granted[k] !== 'write' && !(v === 'read' && granted[k] === 'read'))
  ) as Permissions;
}
