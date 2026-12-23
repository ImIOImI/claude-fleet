// The app's GitHub App settings, token broker and workspace access service,
// wired to config.json, the vault, the manifests and the MCP listeners.

import { BrowserWindow } from 'electron';
import { readWorkspaceManifest, writeWorkspaceManifestGithubAccess } from './workspaces.js';
import { createGithubAccess, type GithubAccessService } from './githubAccess.js';
import type { GithubAppIpcApi } from './githubIpc.js';
import type { GithubAppChange, GithubAppStatus, GithubChange } from '../preload/githubTokenTypes.js';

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

export function getGithubAccessService(): GithubAccessService {
  access ??= createGithubAccess({
    readManifest: readWorkspaceManifest,
    writeManifest: writeWorkspaceManifestGithubAccess,
    accessChanged: () => undefined,
    usage: () => ({ issuedLastHour: 0, lastUsedAt: null, outstanding: 0 }),
    onChanged: (workspaceId) => broadcast('github:changed', { cause: 'access', workspaceId })
  });
  return access;
}

const UNCONFIGURED: GithubAppStatus = { configured: false, appId: null, installations: [], notice: null };

export function getGithubAppService(): GithubAppIpcApi {
  return {
    status: async () => UNCONFIGURED,
    putSettings: async () => {
      throw new Error('not implemented yet');
    },
    clear: async () => UNCONFIGURED,
    refreshInstallations: async () => UNCONFIGURED
  };
}
