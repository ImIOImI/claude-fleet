// The renderer-facing GitHub channels: workspace access rules, agent access
// requests, rule coverage, readiness, and the GitHub App's client secret. The
// secret goes in and never comes back; no response carries a token.

import type { IpcHandleLike } from './vaultIpc.js';
import { assertRendererWorkspaceId } from './vaultScopes.js';
import {
  parseGithubPattern,
  validateGithubAccess,
  validateGithubTokenLifetime,
  type GithubTokenLifetimeOverride,
  type GithubTokenLifetimeView,
  type GithubAccess,
  type GithubAccessAnswer,
  type GithubAccessRequestView,
  type GithubRuleCoverage,
  type GithubClientSecretStatus,
  type GithubReadiness,
  type GithubWorkspaceAccessView
} from '../preload/githubTokenTypes.js';

export const GITHUB_CHANNELS = [
  'github:setWorkspaceAccess',
  'github:workspaceAccess',
  'github:accessRequests',
  'github:answerAccessRequest',
  'github:revokeGrant',
  'github:ruleCoverage',
  'github:readiness',
  'github:clientSecretStatus',
  'github:setClientSecret',
  'github:clearClientSecret',
  'github:tokenLifetime',
  'github:setTokenLifetime',
  'github:workspaceTokenLifetime',
  'github:setWorkspaceTokenLifetime'
] as const;

export interface GithubAccessIpcApi {
  /** `opened`: what the edit form loaded (undefined from callers without one). */
  setWorkspaceAccess(workspaceId: string, access: GithubAccess | null, opened?: GithubAccess | null): Promise<void>;
  workspaceAccess(workspaceId: string): Promise<GithubWorkspaceAccessView | null>;
  accessRequests(): GithubAccessRequestView[];
  /** The service validates the answer. */
  answerAccessRequest(requestId: string, answer: unknown): Promise<void>;
  revokeGrant(workspaceId: string, grantId: string): Promise<void>;
  ruleCoverage(pattern: string): Promise<GithubRuleCoverage>;
  /** Null clears the workspace's override. */
  setWorkspaceTokenLifetime(workspaceId: string, value: GithubTokenLifetimeOverride | null): Promise<void>;
  /** Null when the workspace isn't a container. */
  workspaceTokenLifetime(workspaceId: string): Promise<GithubTokenLifetimeView | null>;
}

export interface GithubAccountIpcApi {
  readiness(): Promise<GithubReadiness>;
  clientSecretStatus(): Promise<GithubClientSecretStatus>;
  /** Validates `raw` itself; errors never echo it. */
  setClientSecret(raw: unknown): Promise<GithubClientSecretStatus>;
  clearClientSecret(): Promise<GithubClientSecretStatus>;
  tokenLifetime(): Promise<GithubTokenLifetimeView>;
  /** Null clears the global setting. */
  setTokenLifetime(value: GithubTokenLifetimeOverride | null): Promise<GithubTokenLifetimeView>;
}

export function registerGithubIpc(ipc: IpcHandleLike, access: GithubAccessIpcApi, account: GithubAccountIpcApi): void {
  ipc.handle('github:setWorkspaceAccess', (_e, workspaceId: unknown, raw: unknown, rawOpened?: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    const opened = rawOpened === undefined ? undefined : rawOpened === null ? null : validateGithubAccess(rawOpened);
    return access.setWorkspaceAccess(workspaceId, raw === null ? null : validateGithubAccess(raw), opened);
  });
  ipc.handle('github:workspaceAccess', (_e, workspaceId: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    return access.workspaceAccess(workspaceId);
  });
  ipc.handle('github:accessRequests', () => access.accessRequests());
  ipc.handle('github:answerAccessRequest', (_e, requestId: unknown, answer: unknown) => {
    if (typeof requestId !== 'string' || !/^[\w-]{1,64}$/.test(requestId)) throw new Error('Bad request id');
    return access.answerAccessRequest(requestId, answer as GithubAccessAnswer);
  });
  ipc.handle('github:revokeGrant', (_e, workspaceId: unknown, grantId: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    if (typeof grantId !== 'string' || !/^[\w-]{1,64}$/.test(grantId)) throw new Error('Bad grant id');
    return access.revokeGrant(workspaceId, grantId);
  });
  ipc.handle('github:ruleCoverage', (_e, raw: unknown) => {
    const pattern = parseGithubPattern(raw);
    if (!pattern) throw new Error('Not a repository pattern');
    return access.ruleCoverage(pattern);
  });
  ipc.handle('github:readiness', () => account.readiness());
  ipc.handle('github:clientSecretStatus', () => account.clientSecretStatus());
  ipc.handle('github:setClientSecret', (_e, raw: unknown) => account.setClientSecret(raw));
  ipc.handle('github:clearClientSecret', () => account.clearClientSecret());
  ipc.handle('github:tokenLifetime', () => account.tokenLifetime());
  ipc.handle('github:setTokenLifetime', (_e, raw: unknown) => account.setTokenLifetime(raw === null ? null : validateGithubTokenLifetime(raw)));
  ipc.handle('github:workspaceTokenLifetime', (_e, workspaceId: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    return access.workspaceTokenLifetime(workspaceId);
  });
  ipc.handle('github:setWorkspaceTokenLifetime', (_e, workspaceId: unknown, raw: unknown) => {
    assertRendererWorkspaceId(workspaceId);
    return access.setWorkspaceTokenLifetime(workspaceId, raw === null ? null : validateGithubTokenLifetime(raw));
  });
}
