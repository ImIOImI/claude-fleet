// The GitHub App's client secret (Settings → Account), needed to scope and
// revoke workspace user tokens. Write-only over IPC: status says whether one is
// saved, never what. Stored with the client ID it was saved for, so a changed
// client ID doesn't pair with a stale secret.

import { GITHUB_CLIENT_SECRET_KEY, GITHUB_CLIENT_SECRET_SCOPE } from '../vaultScopes.js';
import type { GithubClientSecretStatus } from '../../preload/githubTokenTypes.js';

const SECRET_RE = /^[A-Za-z0-9_-]{20,128}$/;
export const MAX_CLIENT_SECRET_CHARS = 512;

export interface ClientSecretVault {
  isVaultAvailable(): Promise<boolean>;
  getSecret(scope: string, key: string): Promise<string | null>;
  setSecret(scope: string, key: string, value: string): Promise<void>;
  deleteAllForWorkspace(scope: string): Promise<void>;
}

export interface ClientSecretDeps {
  vault: ClientSecretVault;
  clientId(): Promise<string | null>;
  /** Runs before the saved secret changes: revoke every outstanding token. */
  beforeChange(): Promise<void>;
  onChanged(): void;
}

function parse(raw: string | null): { clientId: string; secret: string } | null {
  try {
    const o = raw ? (JSON.parse(raw) as { clientId?: unknown; secret?: unknown }) : null;
    return o && typeof o.clientId === 'string' && typeof o.secret === 'string' && o.secret ? { clientId: o.clientId, secret: o.secret } : null;
  } catch {
    return null;
  }
}

export function createClientSecretStore(deps: ClientSecretDeps) {
  async function saved(): Promise<{ clientId: string; secret: string } | null> {
    if (!(await deps.vault.isVaultAvailable())) return null;
    return parse(await deps.vault.getSecret(GITHUB_CLIENT_SECRET_SCOPE, GITHUB_CLIENT_SECRET_KEY));
  }

  async function status(): Promise<GithubClientSecretStatus> {
    const s = await saved();
    const clientId = await deps.clientId();
    return { saved: s !== null, forCurrentClientId: s !== null && s.clientId === clientId };
  }

  return {
    status,

    /** The secret, only when it was saved for `clientId`. Main process only. */
    async get(clientId: string): Promise<string | null> {
      const s = await saved();
      return s && s.clientId === clientId ? s.secret : null;
    },

    async set(raw: unknown): Promise<GithubClientSecretStatus> {
      if (typeof raw !== 'string' || raw.length > MAX_CLIENT_SECRET_CHARS) throw new Error("That isn't a GitHub client secret.");
      const secret = raw.trim();
      if (!SECRET_RE.test(secret)) throw new Error("That isn't a GitHub client secret. Generate one on the GitHub App's settings page.");
      const clientId = await deps.clientId();
      if (!clientId) throw new Error('Set the GitHub App client ID first.');
      if (!(await deps.vault.isVaultAvailable())) throw new Error("Secret storage isn't available, so the client secret can't be saved.");
      await deps.beforeChange();
      await deps.vault.setSecret(GITHUB_CLIENT_SECRET_SCOPE, GITHUB_CLIENT_SECRET_KEY, JSON.stringify({ clientId, secret }));
      deps.onChanged();
      return status();
    },

    async clear(): Promise<GithubClientSecretStatus> {
      await deps.beforeChange();
      if (await deps.vault.isVaultAvailable()) await deps.vault.deleteAllForWorkspace(GITHUB_CLIENT_SECRET_SCOPE);
      deps.onChanged();
      return status();
    }
  };
}

export type ClientSecretStore = ReturnType<typeof createClientSecretStore>;
