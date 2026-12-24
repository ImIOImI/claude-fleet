// The renderer-facing GitHub channels: workspace access, readiness, and the
// GitHub App's client secret. The secret goes in and never comes back; no
// response carries a token.

import type { IpcHandleLike } from './vaultIpc.js';
import { assertRendererWorkspaceId } from './vaultScopes.js';
import {
  validateGithubAccess,
  type GithubAccess,
  type GithubClientSecretStatus,
  type GithubReadiness,
  type GithubWorkspaceAccessView
} from '../preload/githubTokenTypes.js';

export const GITHUB_CHANNELS = [
  'github:setWorkspaceAccess',
  'github:workspaceAccess',
  'github:readiness',
  'github:clientSecretStatus',
  'github:setClientSecret',
  'github:clearClientSecret'
] as const;

export interface GithubAccessIpcApi {
  setWorkspaceAccess(workspaceId: string, access: GithubAccess | null): Promise<void>;
  workspaceAccess(workspaceId: string): Promise<GithubWorkspaceAccessView | null>;
}

export interface GithubAccountIpcApi {
  readiness(): Promise<GithubReadiness>;
  clientSecretStatus(): Promise<GithubClientSecretStatus>;
  /** Validates `raw` itself; errors never echo it. */
  setClientSecret(raw: unknown): Promise<GithubClientSecretStatus>;
  clearClientSecret(): Promise<GithubClientSecretStatus>;
}

export function registerGithubIpc(ipc: IpcHandleLike, access: GithubAccessIpcApi, account: GithubAccountIpcApi): void {
  ipc.handle('github:setWorkspaceAccess', (_e, workspaceId: unknown, raw: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    return access.setWorkspaceAccess(workspaceId, raw === null ? null : validateGithubAccess(raw));
  });
  ipc.handle('github:workspaceAccess', (_e, workspaceId: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    return access.workspaceAccess(workspaceId);
  });
  ipc.handle('github:readiness', () => account.readiness());
  ipc.handle('github:clientSecretStatus', () => account.clientSecretStatus());
  ipc.handle('github:setClientSecret', (_e, raw: unknown) => account.setClientSecret(raw));
  ipc.handle('github:clearClientSecret', () => account.clearClientSecret());
}
