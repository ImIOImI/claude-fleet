// Settings → Account → GitHub App behind githubApp:*. The App ID lives in
// config.json, the private key in the host-only vault scope identity:github-app;
// only status (never the key) goes back to the renderer. Pure: the vault, config
// and the App client are injected.

import { createPrivateKey, type KeyObject } from 'node:crypto';
import { GITHUB_APP_KEY, GITHUB_APP_SCOPE } from '../vaultScopes.js';
import type { GithubAppClient } from './appClient.js';
import type { GithubMinter } from './tokenBroker.js';
import type { GithubAppChange, GithubAppSettingsInput, GithubAppStatus } from '../../preload/githubTokenTypes.js';

const APP_ID_RE = /^[1-9]\d{0,11}$/;

export interface GithubAppVault {
  isVaultAvailable(): Promise<boolean>;
  getSecret(scope: string, key: string): Promise<string | null>;
  setSecret(scope: string, key: string, value: string): Promise<void>;
  deleteAllForWorkspace(scope: string): Promise<void>;
}

export interface GithubAppSettingsDeps {
  vault: GithubAppVault;
  getAppId(): Promise<string | null>;
  setAppId(appId: string | null): Promise<void>;
  createClient(appId: string, key: KeyObject): GithubAppClient;
  /** The App was cleared: revoke every outstanding token. */
  onCleared(): Promise<void>;
  onChanged(change: GithubAppChange): void;
}

/** The App's RSA private key; throws a message that never echoes the input. */
export function parseAppPrivateKey(pem: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey(pem.trim());
  } catch {
    throw new Error("That isn't a PEM private key. Paste the .pem file GitHub generated for the App.");
  }
  if (key.asymmetricKeyType !== 'rsa') throw new Error('The GitHub App private key must be an RSA key.');
  return key;
}

function discoveryNotice(err: unknown): string {
  const status = (err as { githubStatus?: unknown })?.githubStatus;
  if (status === 401) return 'GitHub rejected the App ID or private key (401). Check both.';
  const msg = err instanceof Error && err.name === 'AppTokenError' ? err.message : 'unexpected error';
  return `Couldn't list the App's installations: ${msg}.`;
}

export class GithubAppSettings {
  private client: GithubAppClient | null = null;
  private clientAppId: string | null = null;
  private notice: string | null = null;
  private readonly autoListed = new WeakSet<GithubAppClient>();
  /** Serializes writes so a clear can't interleave with a save. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: GithubAppSettingsDeps) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.catch(() => undefined).then(fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** The App client for the saved settings, or null when the App isn't configured. */
  async currentClient(): Promise<GithubAppClient | null> {
    const appId = await this.deps.getAppId();
    if (!appId) return null;
    if (this.client && this.clientAppId === appId) return this.client;
    const pem = await this.deps.vault.getSecret(GITHUB_APP_SCOPE, GITHUB_APP_KEY);
    if (!pem) return null;
    let key: KeyObject;
    try {
      key = parseAppPrivateKey(pem);
    } catch {
      return null;
    }
    this.client = this.deps.createClient(appId, key);
    this.clientAppId = appId;
    return this.client;
  }

  /** The broker's minter; null when the App isn't configured. */
  async minter(): Promise<GithubMinter | null> {
    return this.currentClient();
  }

  async status(): Promise<GithubAppStatus> {
    const client = await this.currentClient();
    const appId = await this.deps.getAppId();
    if (!client) return { configured: false, appId, installations: [], notice: this.notice };
    let installations = client.installations();
    // Listed once per client here; a failure stays a notice until a refresh or a settings change.
    if (!installations && !this.autoListed.has(client)) {
      this.autoListed.add(client);
      try {
        installations = await client.refresh();
        this.notice = null;
      } catch (err) {
        this.notice = discoveryNotice(err);
      }
    }
    return { configured: true, appId, installations: installations ?? [], notice: this.notice };
  }

  putSettings(input: GithubAppSettingsInput): Promise<GithubAppStatus> {
    return this.serial(async () => {
      const appId = typeof input.appId === 'string' ? input.appId.trim() : '';
      if (!APP_ID_RE.test(appId)) throw new Error('The GitHub App ID is the number on the App’s settings page.');
      const pem = input.privateKeyPem?.trim() || null;
      if (pem) parseAppPrivateKey(pem);
      else if (!(await this.deps.vault.getSecret(GITHUB_APP_SCOPE, GITHUB_APP_KEY))) throw new Error("Add the App's private key (.pem).");
      if (!(await this.deps.vault.isVaultAvailable())) throw new Error("The vault is unavailable, so the App's private key can't be saved.");
      if (pem) await this.deps.vault.setSecret(GITHUB_APP_SCOPE, GITHUB_APP_KEY, `${pem}\n`);
      await this.deps.setAppId(appId);
      this.client = null;
      this.clientAppId = null;
      this.notice = null;
      await this.refreshLocked();
      this.deps.onChanged({ cause: 'settings' });
      return this.status();
    });
  }

  clear(): Promise<GithubAppStatus> {
    return this.serial(async () => {
      // The ID goes first: a request arriving during the revoke-all would otherwise mint with the saved key.
      try {
        await this.deps.setAppId(null);
      } finally {
        this.client = null;
        this.clientAppId = null;
        this.notice = null;
        await this.deps.onCleared();
      }
      await this.deps.vault.deleteAllForWorkspace(GITHUB_APP_SCOPE);
      this.deps.onChanged({ cause: 'cleared' });
      return this.status();
    });
  }

  refreshInstallations(): Promise<GithubAppStatus> {
    return this.serial(async () => {
      await this.refreshLocked();
      this.deps.onChanged({ cause: 'installations' });
      return this.status();
    });
  }

  private async refreshLocked(): Promise<void> {
    const client = await this.currentClient();
    if (!client) return;
    try {
      await client.refresh();
      this.notice = null;
    } catch (err) {
      this.notice = discoveryNotice(err);
    }
  }
}
