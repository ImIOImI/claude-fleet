// The desktop's GitHub App: installations discovered with GET /app/installations
// and one no-cache minter per installation (src/host/appToken.ts), so a repo is
// minted through its owner's installation.

import type { KeyObject } from 'node:crypto';
import {
  createTokenMinter,
  listAppInstallations,
  revokeInstallationToken,
  type AppInstallation,
  type Permissions,
  type ScopedToken,
  type TokenMinter
} from '../../host/appToken.js';
import { DEFAULT_LOADOUTS_REPO } from '../../host/loadoutPins.js';

/** An unknown owner re-lists installations at most this often. */
export const REDISCOVER_MS = 60_000;
/** Read-only on the desktop too (D168). */
export const DESKTOP_READ_ONLY_REPOS: readonly string[] = [DEFAULT_LOADOUTS_REPO.toLowerCase()];
const USER_AGENT = 'claude-fleet';

export class GithubAppNotInstalledError extends Error {
  constructor(readonly owner: string) {
    super(`the GitHub App isn't installed on ${owner}`);
    this.name = 'GithubAppNotInstalledError';
  }
}

export interface GithubAppClientOptions {
  appId: string;
  key: KeyObject;
  apiBase?: string;
  fetch?: typeof fetch;
  now?: () => number;
  readOnly?: readonly string[];
}

export interface GithubAppClient {
  /** The last listing, or null before the first. */
  installations(): AppInstallation[] | null;
  refresh(): Promise<AppInstallation[]>;
  /** A fresh token for one `owner/repo`; a read-only repo is clamped to read. */
  mint(repo: string, permissions: Permissions): Promise<ScopedToken>;
}

/** Every key at read; `workflows` has no read level. */
function clampToRead(p: Permissions): Permissions {
  return Object.fromEntries(Object.keys(p).filter((k) => k !== 'workflows').map((k) => [k, 'read'])) as Permissions;
}

export function createGithubAppClient(o: GithubAppClientOptions): GithubAppClient {
  const now = o.now ?? Date.now;
  const readOnly = (o.readOnly ?? DESKTOP_READ_ONLY_REPOS).map((r) => r.toLowerCase());
  let listed: AppInstallation[] | null = null;
  let listing: Promise<AppInstallation[]> | null = null;
  let listedAt = -Infinity;
  const minters = new Map<number, TokenMinter>();

  function refresh(): Promise<AppInstallation[]> {
    listing ??= listAppInstallations({ appId: o.appId, key: o.key }, { apiBase: o.apiBase, fetch: o.fetch, now, userAgent: USER_AGENT })
      .then((l) => {
        listed = l;
        return l;
      })
      .finally(() => {
        listedAt = now();
        listing = null;
      });
    return listing;
  }

  const find = (l: AppInstallation[], owner: string) => l.find((i) => i.owner.toLowerCase() === owner.toLowerCase());

  function minterFor(inst: AppInstallation): TokenMinter {
    let m = minters.get(inst.id);
    if (!m) {
      const owner = inst.owner.toLowerCase();
      // appToken matches read-only entries by name within one installation, so pass only this owner's.
      const mine = readOnly.filter((r) => r.startsWith(`${owner}/`));
      m = createTokenMinter({
        creds: { appId: o.appId, installationId: String(inst.id), key: o.key },
        apiBase: o.apiBase,
        fetch: o.fetch,
        now,
        cache: false,
        userAgent: USER_AGENT,
        readOnly: () => mine
      });
      minters.set(inst.id, m);
    }
    return m;
  }

  return {
    installations: () => (listed ? listed.map((i) => ({ ...i })) : null),
    refresh,
    async mint(repo, permissions) {
      const slash = repo.indexOf('/');
      const owner = repo.slice(0, slash);
      const name = repo.slice(slash + 1);
      let inst = find(listed ?? (await refresh()), owner);
      if (!inst && now() - listedAt >= REDISCOVER_MS) inst = find(await refresh(), owner);
      if (!inst) throw new GithubAppNotInstalledError(owner);
      const perms = readOnly.includes(repo.toLowerCase()) ? clampToRead(permissions) : permissions;
      return minterFor(inst).mint({ repositories: [name], permissions: perms });
    }
  };
}

/** Revocation needs only the token, so it works after the App is cleared. */
export function createRevoker(o: { apiBase?: string; fetch?: typeof fetch } = {}): (token: string) => Promise<boolean> {
  return (token) => revokeInstallationToken(token, { ...o, userAgent: USER_AGENT });
}
