// Whether workspaces can get GitHub tokens right now, and the minter when they
// can: a GitHub App client ID (Iv…), its client secret, and an expiring
// device-flow sign-in. Pure: identity, config and vault are injected.

import { githubClientIdKind } from '../../preload/githubClientId.js';
import type { GithubReadiness, GithubReadinessReason } from '../../preload/githubTokenTypes.js';
import type { Permissions } from '../../host/appToken.js';
import { revokeUserToken, scopeUserToken, type GithubAppCredentials, type UserTokenHttp } from './userTokens.js';

export const READINESS_MESSAGES: Record<Exclude<GithubReadinessReason, 'ready'>, string> = {
  'no-client-id': "GitHub sign-in isn't set up. Enter the GitHub App's client ID in Settings → Account.",
  'not-app-client-id': "The client ID in Settings → Account isn't a GitHub App's (Iv…), so workspaces can't use this sign-in.",
  'no-vault': "Secret storage isn't available on this computer, so workspace GitHub tokens can't be tracked for revocation and aren't issued.",
  'no-secret': "Add the GitHub App's client secret in Settings → Account.",
  'signed-out': 'Sign in with GitHub in Settings → Account.',
  'not-expiring': "Your GitHub sign-in doesn't expire, so it isn't a GitHub App sign-in. Sign in with GitHub again in Settings → Account.",
  unavailable: "Your GitHub sign-in expired and couldn't be renewed. Check the connection, or sign in again in Settings → Account."
};
/** `signed-out` because the stored sign-in was issued by a different client ID. */
export const APP_CHANGED_MESSAGE = 'Sign in again: the GitHub App changed. Use Sign in with GitHub in Settings → Account.';

export type WorkspaceTokenState = 'available' | 'signed-out' | 'not-github-app';
export type WorkspaceTokenResult =
  | { ok: true; token: string; expiresAt: number; login: string }
  | { ok: false; reason: 'signed-out' | 'not-github-app' | 'unavailable'; appChanged?: true };

export interface UserSourceDeps {
  clientId(): Promise<string | null>;
  /** Whether issued tokens can be journaled (D237). */
  journalAvailable(): Promise<boolean>;
  /** The saved secret, only when it was saved for `clientId`. */
  clientSecret(clientId: string): Promise<string | null>;
  /** No refresh, no network. */
  tokenState(): Promise<{ state: WorkspaceTokenState; login: string | null; appChanged?: true }>;
  /** Refreshes the base token when due. */
  workspaceToken(): Promise<WorkspaceTokenResult>;
  http?: UserTokenHttp;
}

export interface IssuedUserToken {
  token: string;
  clientId: string;
  expiresAt: number;
  /** Bound to the credentials it was minted with, so it still works after they change. */
  revoke(): Promise<void>;
}

export interface UserMinter {
  login: string;
  mint(repo: string, permissions: Permissions): Promise<IssuedUserToken>;
}

export type UserSourceResult = { ok: true; minter: UserMinter } | { ok: false; reason: Exclude<GithubReadinessReason, 'ready'>; message: string };

const notReady = (reason: Exclude<GithubReadinessReason, 'ready'>, login: string | null = null, appChanged = false): GithubReadiness => ({
  ok: false,
  reason,
  login,
  message: appChanged && reason === 'signed-out' ? APP_CHANGED_MESSAGE : READINESS_MESSAGES[reason]
});

const tokenMessage = (reason: Exclude<GithubReadinessReason, 'ready'>, appChanged?: true): string =>
  appChanged && reason === 'signed-out' ? APP_CHANGED_MESSAGE : READINESS_MESSAGES[reason];

export function createUserSource(deps: UserSourceDeps) {
  async function credentials(): Promise<GithubAppCredentials | Exclude<GithubReadinessReason, 'ready'>> {
    const clientId = await deps.clientId();
    if (!clientId) return 'no-client-id';
    if (githubClientIdKind(clientId) !== 'github-app') return 'not-app-client-id';
    if (!(await deps.journalAvailable())) return 'no-vault';
    const clientSecret = await deps.clientSecret(clientId);
    return clientSecret ? { clientId, clientSecret } : 'no-secret';
  }

  return {
    /** For the UI; never refreshes or calls GitHub. */
    async readiness(): Promise<GithubReadiness> {
      const c = await credentials();
      const { state, login, appChanged } = await deps.tokenState();
      if (typeof c === 'string') return notReady(c, state === 'available' ? login : null);
      if (state === 'signed-out') return notReady('signed-out', null, !!appChanged);
      if (state === 'not-github-app') return notReady('not-expiring', login);
      return { ok: true, reason: 'ready', login, message: null };
    },

    /** GitHub reads that need no scoping (repo visibility, owner listings). The token never leaves main. */
    async withBaseToken<T>(fn: (baseToken: string, login: string) => Promise<T>): Promise<T> {
      const w = await deps.workspaceToken();
      if (!w.ok) throw new Error(tokenMessage(w.reason === 'not-github-app' ? 'not-expiring' : w.reason, w.appChanged));
      return fn(w.token, w.login);
    },

    async source(): Promise<UserSourceResult> {
      const c = await credentials();
      if (typeof c === 'string') return { ok: false, reason: c, message: READINESS_MESSAGES[c] };
      const w = await deps.workspaceToken();
      if (!w.ok) {
        const reason = w.reason === 'not-github-app' ? 'not-expiring' : w.reason;
        return { ok: false, reason, message: tokenMessage(reason, w.appChanged) };
      }
      return {
        ok: true,
        minter: {
          login: w.login,
          async mint(repo, permissions) {
            const t = await scopeUserToken(c, { baseToken: w.token, repo, permissions, ...deps.http });
            return { ...t, clientId: c.clientId, revoke: () => revokeUserToken(c, t.token, deps.http) };
          }
        }
      };
    }
  };
}

export type UserSource = ReturnType<typeof createUserSource>;
