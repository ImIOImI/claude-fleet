// The app's GitHub App settings, token broker and workspace access service,
// wired to config.json, the vault, the manifests, the per-workspace MCP dirs
// and the MCP listeners.

import { app, BrowserWindow } from 'electron';
import * as vault from './vault.js';
import { getGithubAppId, setGithubAppId } from './config.js';
import { readWorkspaceManifest, writeWorkspaceManifestGithubAccess } from './workspaces.js';
import { createGithubAccess, type GithubAccessService } from './githubAccess.js';
import { createGithubAppClient, createRevoker } from './github/appClient.js';
import { GithubAppSettings } from './github/appSettings.js';
import { GithubTokenBroker } from './github/tokenBroker.js';
import { writeGithubFiles, writeGithubShim } from './github/filesWriter.js';
import { githubShimDir } from './github/containerEnv.js';
import { mcpWorkspaceSocketDir, MCP_TCP_PORT } from './mcpSocket.js';
import { setGithubTokenHandlers } from './mcpServer.js';
import { logError } from './errorLog.js';
import type { GithubAppIpcApi } from './githubIpc.js';
import type { GithubAppChange, GithubChange } from '../preload/githubTokenTypes.js';

const SWEEP_EVERY_MS = 60_000;
const TOKENS_PUSH_MS = 1_000;

let settings: GithubAppSettings | null = null;
let broker: GithubTokenBroker | null = null;
let access: GithubAccessService | null = null;

function broadcast(channel: 'github:changed' | 'githubApp:changed', change: GithubChange | GithubAppChange): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
    try {
      w.webContents.send(channel, change);
    } catch {
      /* mid-teardown */
    }
  }
}

/** One `github:changed` per workspace per second while tokens churn. */
const pendingTokenPush = new Set<string>();
function pushTokens(workspaceId: string): void {
  if (pendingTokenPush.has(workspaceId)) return;
  pendingTokenPush.add(workspaceId);
  setTimeout(() => {
    pendingTokenPush.delete(workspaceId);
    broadcast('github:changed', { cause: 'tokens', workspaceId });
  }, TOKENS_PUSH_MS).unref?.();
}

export function getGithubAppSettings(): GithubAppSettings {
  settings ??= new GithubAppSettings({
    vault,
    getAppId: getGithubAppId,
    setAppId: setGithubAppId,
    createClient: (appId, key) => createGithubAppClient({ appId, key }),
    onCleared: () => getGithubTokenBroker().revokeAll(),
    onChanged: (c) => broadcast('githubApp:changed', c)
  });
  return settings;
}

export function getGithubAppService(): GithubAppIpcApi {
  const s = getGithubAppSettings();
  return {
    status: () => s.status(),
    putSettings: (i) => s.putSettings(i),
    clear: () => s.clear(),
    refreshInstallations: () => s.refreshInstallations()
  };
}

export function getGithubTokenBroker(): GithubTokenBroker {
  broker ??= new GithubTokenBroker({
    readWorkspace: readWorkspaceManifest,
    minter: () => getGithubAppSettings().minter(),
    revoke: createRevoker(),
    onTokensChanged: pushTokens,
    log: (e) => {
      if (e.outcome === 'revoked') return;
      const warn = e.outcome === 'refused' || e.outcome === 'error' || e.outcome === 'revoke-failed';
      logError({
        source: 'main',
        type: 'github-token',
        level: warn ? 'warn' : 'info',
        message: `github token for ${e.repo}: ${e.outcome}${e.code ? ` (${e.code})` : ''}`,
        workspaceId: e.workspaceId,
        extra: { repo: e.repo, outcome: e.outcome, ...(e.code ? { code: e.code } : {}) }
      });
    }
  });
  return broker;
}

export function getGithubAccessService(): GithubAccessService {
  access ??= createGithubAccess({
    readManifest: readWorkspaceManifest,
    writeManifest: writeWorkspaceManifestGithubAccess,
    accessChanged: (id, next, prev) => void getGithubTokenBroker().accessChanged(id, next, prev),
    usage: (id) => getGithubTokenBroker().usage(id),
    onChanged: (workspaceId) => broadcast('github:changed', { cause: 'access', workspaceId })
  });
  return access;
}

/** Answer `fleet/githubToken` / `fleet/githubRevoke` on the MCP listeners and run the 15-minute sweep. */
export function installGithubTokens(): void {
  const b = getGithubTokenBroker();
  setGithubTokenHandlers({ token: (id, p) => b.token(id, p), revoke: (id, p) => b.revokeToken(id, p) });
  setInterval(() => void b.sweep(), SWEEP_EVERY_MS).unref?.();
}

/** The workspace was removed: revoke its outstanding tokens. */
export function forgetGithubWorkspace(id: string): void {
  void getGithubTokenBroker().forgetWorkspace(id);
}

/** Best-effort rewrite of one container workspace's gh-cred.cjs and the shared gh shim. */
export function refreshGithubFiles(id: string): void {
  const userData = app.getPath('userData');
  Promise.all([writeGithubFiles(mcpWorkspaceSocketDir(userData, id), { tcpPort: MCP_TCP_PORT }), writeGithubShim(githubShimDir(userData))]).catch(
    (e: unknown) => logError({ source: 'main', type: 'github-files-write', level: 'warn', message: String(e), workspaceId: id })
  );
}
