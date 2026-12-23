// The renderer-facing GitHub App settings (githubApp:*) and workspace access
// (github:*) channels. The private key goes in and never comes back; no
// response carries a token.

import type { IpcHandleLike } from './vaultIpc.js';
import { assertRendererWorkspaceId } from './vaultScopes.js';
import {
  validateGithubAccess,
  type GithubAccess,
  type GithubAppSettingsInput,
  type GithubAppStatus,
  type GithubWorkspaceAccessView
} from '../preload/githubTokenTypes.js';

export const GITHUB_APP_CHANNELS = ['githubApp:status', 'githubApp:putSettings', 'githubApp:clear', 'githubApp:refreshInstallations'] as const;
export const GITHUB_ACCESS_CHANNELS = ['github:setWorkspaceAccess', 'github:workspaceAccess'] as const;

export interface GithubAppIpcApi {
  status(): Promise<GithubAppStatus>;
  putSettings(s: GithubAppSettingsInput): Promise<GithubAppStatus>;
  clear(): Promise<GithubAppStatus>;
  refreshInstallations(): Promise<GithubAppStatus>;
}

export interface GithubAccessIpcApi {
  setWorkspaceAccess(workspaceId: string, access: GithubAccess | null): Promise<void>;
  workspaceAccess(workspaceId: string): Promise<GithubWorkspaceAccessView | null>;
}

/** A PEM is a few KB; anything far larger isn't one. */
export const MAX_PEM_CHARS = 16_384;

export function registerGithubIpc(ipc: IpcHandleLike, app: GithubAppIpcApi, access: GithubAccessIpcApi): void {
  ipc.handle('githubApp:status', () => app.status());
  ipc.handle('githubApp:putSettings', (_e, raw: unknown) => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('invalid GitHub App settings');
    const { appId, privateKeyPem } = raw as Record<string, unknown>;
    if (typeof appId !== 'string') throw new Error('GitHub App ID must be a string');
    if (privateKeyPem !== undefined && privateKeyPem !== null && (typeof privateKeyPem !== 'string' || privateKeyPem.length > MAX_PEM_CHARS)) {
      throw new Error('The GitHub App private key must be a PEM file');
    }
    return app.putSettings({ appId, ...(typeof privateKeyPem === 'string' && privateKeyPem.trim() ? { privateKeyPem } : {}) });
  });
  ipc.handle('githubApp:clear', () => app.clear());
  ipc.handle('githubApp:refreshInstallations', () => app.refreshInstallations());
  ipc.handle('github:setWorkspaceAccess', (_e, workspaceId: unknown, raw: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    return access.setWorkspaceAccess(workspaceId, raw === null ? null : validateGithubAccess(raw));
  });
  ipc.handle('github:workspaceAccess', (_e, workspaceId: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    return access.workspaceAccess(workspaceId);
  });
}
