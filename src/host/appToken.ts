// GitHub App installation tokens, each scoped to the repositories a request
// names. The private key stays a KeyObject in this process; only tokens leave.
import { createPrivateKey, createSign, type KeyObject } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { GithubAppConfig } from './config.js';

export const GITHUB_API = 'https://api.github.com';
/** A token handed out is good for at least this long. */
export const REFRESH_BEFORE_MS = 5 * 60_000;
const REPO_NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const OWNER = /^[A-Za-z0-9-]{1,39}$/;
const PERMISSION = /^[a-z_]{1,64}$/;
const MAX_CACHED = 64;
const MAX_INFLIGHT = 4;
const MAX_BACKOFF_MS = 60_000;

/** Default and ceiling when config `github.permissions` is unset. */
export const DEFAULT_PERMISSIONS: Readonly<Permissions> = Object.freeze({
  contents: 'write',
  pull_requests: 'write',
  issues: 'write',
  checks: 'read',
  actions: 'read',
  statuses: 'read',
  metadata: 'read'
});

export type Permissions = Record<string, 'read' | 'write'>;
export interface AppCredentials { appId: string; installationId: string; key: KeyObject }

export class AppTokenError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    /** GitHub's own HTTP status, when GitHub answered with an error. */
    readonly githubStatus?: number
  ) {
    super(message);
    this.name = 'AppTokenError';
  }
}

export async function loadAppCredentials(e: GithubAppConfig): Promise<AppCredentials> {
  let pem: string;
  try {
    pem = await readFile(e.keyFile, 'utf8');
  } catch (err) {
    throw new Error(`cannot read github.keyFile: ${(err as NodeJS.ErrnoException).code ?? 'error'}`);
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error('github.keyFile is not a PEM private key');
  }
  if (key.asymmetricKeyType !== 'rsa') throw new Error('github.keyFile must be an RSA key');
  return { appId: e.appId, installationId: e.installationId, key };
}

const b64url = (v: string | Buffer) => Buffer.from(v).toString('base64url');

/** iat is backdated 60 s for clock drift; GitHub caps exp − iat at 10 min. */
export function appJwt(c: Pick<AppCredentials, 'appId' | 'key'>, nowMs: number): string {
  const iat = Math.floor(nowMs / 1000) - 60;
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify({ iat, exp: iat + 540, iss: c.appId }));
  return `${head}.${body}.${b64url(createSign('RSA-SHA256').update(`${head}.${body}`).sign(c.key))}`;
}

export interface TokenRequest { owner?: string; repositories: string[]; permissions?: Permissions }
export interface ScopedToken { token: string; expiresAt: number; repositories: string[] }

export function validateTokenRequest(raw: unknown): TokenRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppTokenError('request must be an object', 400);
  const { owner, repositories, permissions } = raw as Record<string, unknown>;
  if (owner !== undefined && (typeof owner !== 'string' || !OWNER.test(owner))) throw new AppTokenError('owner must be a GitHub login', 400);
  if (!Array.isArray(repositories) || repositories.length === 0 || repositories.length > 100) {
    throw new AppTokenError('repositories must list 1 to 100 repository names', 400);
  }
  for (const r of repositories) if (typeof r !== 'string' || !REPO_NAME.test(r) || r === '.' || r === '..') throw new AppTokenError('repositories must be repository names', 400);
  let perms: Permissions | undefined;
  if (permissions !== undefined) {
    if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) throw new AppTokenError('permissions must be an object', 400);
    perms = {};
    for (const [k, v] of Object.entries(permissions)) {
      if (!PERMISSION.test(k) || (v !== 'read' && v !== 'write')) throw new AppTokenError('permissions must map names to "read" or "write"', 400);
      perms[k] = v;
    }
    if (Object.keys(perms).length === 0) throw new AppTokenError('permissions must not be empty', 400);
  }
  return {
    ...(typeof owner === 'string' ? { owner } : {}),
    repositories: [...new Set((repositories as string[]).map((r) => r.toLowerCase()))].sort(),
    ...(perms ? { permissions: perms } : {})
  };
}

const LEVEL = { read: 1, write: 2 } as const;
/** GitHub App permissions with no read level. */
const WRITE_ONLY = new Set(['workflows']);

/** Every entry of `p` is in `ceiling` at the same or a lower level. */
function within(p: unknown, ceiling: Readonly<Permissions>): boolean {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return false;
  return Object.entries(p as Record<string, unknown>).every(([k, v]) => {
    const max = Object.hasOwn(ceiling, k) ? ceiling[k] : undefined;
    return max !== undefined && (v === 'read' || v === 'write') && LEVEL[v] <= LEVEL[max];
  });
}

export interface MinterOptions {
  creds: AppCredentials;
  apiBase?: string;
  fetch?: typeof fetch;
  now?: () => number;
  /** false: every mint is a fresh token, never shared or reused (the desktop revokes each after one operation). */
  cache?: boolean;
  userAgent?: string;
  /** Host config `github.repositories`: when set, nothing outside it is minted. */
  allow?: () => readonly string[] | null;
  /** Host config `github.permissions`: the default and the ceiling; null = DEFAULT_PERMISSIONS. */
  permissions?: () => Permissions | null;
  /** Host config `github.readOnlyRepositories` (owner/repo): a request naming one is clamped to read. */
  readOnly?: () => readonly string[] | null;
}

export interface TokenMinter {
  /** The installation's account login, fetched once. */
  account(): Promise<string>;
  mint(req: unknown): Promise<ScopedToken>;
  /** Revoke an installation token; false when GitHub no longer accepts it. */
  revoke(token: string): Promise<boolean>;
}

const API_HEADERS = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } as const;

/** `DELETE /installation/token`, authenticated by the token itself: true when revoked, false when already invalid. */
export async function revokeInstallationToken(
  token: string,
  o: { apiBase?: string; fetch?: typeof fetch; userAgent?: string } = {}
): Promise<boolean> {
  const api = (o.apiBase ?? GITHUB_API).replace(/\/$/, '');
  let res: Response;
  try {
    res = await (o.fetch ?? fetch)(`${api}/installation/token`, {
      method: 'DELETE',
      headers: { authorization: `token ${token}`, ...API_HEADERS, 'user-agent': o.userAgent ?? 'fleet-host' },
      signal: AbortSignal.timeout(10_000)
    });
  } catch {
    throw new AppTokenError('GitHub is unreachable', 503);
  }
  await res.arrayBuffer().catch(() => undefined);
  if (res.status === 204) return true;
  if (res.status === 401) return false;
  throw new AppTokenError(`GitHub DELETE /installation/token → ${res.status}`, 502, res.status);
}

export interface AppInstallation { owner: string; id: number }

/** `GET /app/installations`, every page: the accounts the App is installed on. */
export async function listAppInstallations(
  creds: Pick<AppCredentials, 'appId' | 'key'>,
  o: { apiBase?: string; fetch?: typeof fetch; now?: () => number; userAgent?: string } = {}
): Promise<AppInstallation[]> {
  const api = (o.apiBase ?? GITHUB_API).replace(/\/$/, '');
  const now = o.now ?? Date.now;
  const out: AppInstallation[] = [];
  for (let page = 1; page <= 20; page++) {
    let res: Response;
    try {
      res = await (o.fetch ?? fetch)(`${api}/app/installations?per_page=100&page=${page}`, {
        headers: { authorization: `Bearer ${appJwt(creds, now())}`, ...API_HEADERS, 'user-agent': o.userAgent ?? 'fleet-host' },
        signal: AbortSignal.timeout(10_000)
      });
    } catch {
      throw new AppTokenError('GitHub is unreachable', 503);
    }
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      throw new AppTokenError(`GitHub GET /app/installations → ${res.status}`, 502, res.status);
    }
    const j = (await res.json()) as unknown;
    if (!Array.isArray(j)) throw new AppTokenError('GitHub returned no installation list');
    for (const i of j as { id?: unknown; account?: { login?: unknown } }[]) {
      if (typeof i?.id === 'number' && typeof i.account?.login === 'string') out.push({ owner: i.account.login, id: i.id });
    }
    if (j.length < 100) break;
  }
  return out;
}

export function createTokenMinter(o: MinterOptions): TokenMinter {
  const api = (o.apiBase ?? GITHUB_API).replace(/\/$/, '');
  const f = o.fetch ?? fetch;
  const now = o.now ?? Date.now;
  const cache = new Map<string, ScopedToken>();
  const inflight = new Map<string, Promise<ScopedToken>>();
  let accountP: Promise<string> | null = null;
  let blockedUntil = 0;
  let running = 0;
  const queue: (() => void)[] = [];

  async function slot<T>(fn: () => Promise<T>): Promise<T> {
    if (running >= MAX_INFLIGHT) await new Promise<void>((r) => queue.push(r));
    running++;
    try {
      return await fn();
    } finally {
      running--;
      queue.shift()?.();
    }
  }

  function rateLimitMs(res: Response): number | null {
    const retry = res.headers.get('retry-after');
    const remaining = res.headers.get('x-ratelimit-remaining');
    if (res.status !== 429 && !(res.status === 403 && (retry || remaining === '0'))) return null;
    const reset = Number(res.headers.get('x-ratelimit-reset'));
    const ms = retry && Number.isFinite(Number(retry)) ? Number(retry) * 1000 : Number.isFinite(reset) && reset > 0 ? reset * 1000 - now() : MAX_BACKOFF_MS;
    return Math.min(Math.max(ms, 1_000), MAX_BACKOFF_MS);
  }

  async function call(method: string, path: string, body?: unknown): Promise<unknown> {
    if (now() < blockedUntil) throw new AppTokenError('GitHub rate limit; retry shortly', 503);
    let res: Response;
    try {
      res = await f(`${api}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${appJwt(o.creds, now())}`,
          ...API_HEADERS,
          'user-agent': o.userAgent ?? 'fleet-host',
          ...(body ? { 'content-type': 'application/json' } : {})
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000)
      });
    } catch {
      throw new AppTokenError('GitHub is unreachable', 503);
    }
    if (!res.ok) {
      const limited = rateLimitMs(res);
      if (limited !== null) {
        blockedUntil = now() + limited;
        throw new AppTokenError(`GitHub rate limit; retry in ${Math.ceil(limited / 1000)} s`, 503);
      }
      if (res.status === 404) throw new AppTokenError(`GitHub ${method} installation → 404; check github.installationId`, 502, 404);
      const msg = await res.json().then(
        (j: unknown) => {
          const m = (j as { message?: unknown } | null)?.message;
          return typeof m === 'string' ? m.slice(0, 200) : '';
        },
        () => ''
      );
      const where = `${method} ${path.replace(/\d+/g, ':id')}`;
      throw new AppTokenError(`GitHub ${where} → ${res.status}${msg ? `: ${msg}` : ''}`, res.status === 422 ? 400 : 502, res.status);
    }
    return res.json();
  }

  function account(): Promise<string> {
    accountP ??= call('GET', `/app/installations/${o.creds.installationId}`).then((j) => {
      const login = (j as { account?: { login?: unknown } }).account?.login;
      if (typeof login !== 'string') throw new AppTokenError('the installation has no account login');
      return login;
    });
    accountP.catch(() => (accountP = null));
    return accountP;
  }

  async function fetchToken(req: { repositories: string[]; permissions: Permissions }): Promise<ScopedToken> {
    const j = (await slot(() =>
      call('POST', `/app/installations/${o.creds.installationId}/access_tokens`, { repositories: req.repositories, permissions: req.permissions })
    )) as { token?: unknown; expires_at?: unknown; repositories?: { name?: unknown }[]; permissions?: unknown };
    const expiresAt = typeof j.expires_at === 'string' ? Date.parse(j.expires_at) : NaN;
    if (typeof j.token !== 'string' || !Number.isFinite(expiresAt)) throw new AppTokenError('GitHub returned no token');
    const granted = (j.repositories ?? []).map((r) => String(r.name).toLowerCase()).sort();
    if (granted.join(',') !== req.repositories.join(',')) throw new AppTokenError('GitHub scoped the token to other repositories');
    // GitHub adds metadata: read to every token.
    if (!within(j.permissions, { metadata: 'read', ...req.permissions })) throw new AppTokenError('GitHub granted the token wider permissions than asked');
    return { token: j.token, expiresAt, repositories: granted };
  }

  return {
    account,
    async mint(raw) {
      const v = validateTokenRequest(raw);
      const allow = o.allow?.();
      if (allow) {
        const allowed = new Set(allow.map((r) => r.toLowerCase()));
        const outside = v.repositories.filter((r) => !allowed.has(r));
        if (outside.length) throw new AppTokenError(`not in github.repositories: ${outside.join(', ')}`, 403);
      }
      if (v.owner && v.owner.toLowerCase() !== (await account()).toLowerCase()) {
        throw new AppTokenError(`owner ${v.owner} is not this installation's account`, 403);
      }
      const ceiling = o.permissions?.() ?? DEFAULT_PERMISSIONS;
      if (v.permissions && !within(v.permissions, ceiling)) throw new AppTokenError('permissions exceed github.permissions', 403);
      // The installation mints only its own account's repositories, so the name decides; one token covers every
      // repository it names, so a read-only one clamps the whole request.
      const readOnlyNames = new Set((o.readOnly?.() ?? []).map((r) => r.slice(r.indexOf('/') + 1).toLowerCase()));
      const readOnly = v.repositories.filter((r) => readOnlyNames.has(r));
      let requested: Permissions = v.permissions ?? ceiling;
      if (readOnly.length) {
        if (v.permissions) {
          if (Object.values(v.permissions).some((x) => x !== 'read')) {
            throw new AppTokenError(`${readOnly.join(', ')} ${readOnly.length > 1 ? 'are' : 'is'} read-only (github.readOnlyRepositories)`, 403);
          }
        } else {
          requested = Object.fromEntries(Object.keys(ceiling).filter((k) => !WRITE_ONLY.has(k)).map((k) => [k, 'read'])) as Permissions;
        }
      }
      const permissions = Object.fromEntries(Object.entries(requested).sort(([a], [b]) => a.localeCompare(b))) as Permissions;
      const req = { repositories: v.repositories, permissions };
      if (o.cache === false) return fetchToken(req);
      const key = JSON.stringify(req);
      const hit = cache.get(key);
      if (hit && hit.expiresAt - now() > REFRESH_BEFORE_MS) return hit;
      let p = inflight.get(key);
      if (!p) {
        p = fetchToken(req).finally(() => inflight.delete(key));
        inflight.set(key, p);
      }
      const tok = await p;
      cache.delete(key);
      cache.set(key, tok);
      while (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value!);
      return tok;
    },
    async revoke(token) {
      for (const [k, t] of cache) if (t.token === token) cache.delete(k);
      return revokeInstallationToken(token, { apiBase: api, fetch: f, userAgent: o.userAgent });
    }
  };
}
