// Workspace GitHub tokens wired to the desktop sign-in, the vault, the
// manifests, the per-workspace MCP dirs and the MCP listeners.

import { app, BrowserWindow } from 'electron';
import * as vault from './vault.js';
import { readWorkspaceManifest, writeWorkspaceManifestGithubAccess } from './workspaces.js';
import { createGithubAccess, type GithubAccessService } from './githubAccess.js';
import { createClientSecretStore, type ClientSecretStore } from './github/clientSecret.js';
import { createUserSource, type UserSource, type WorkspaceTokenResult, type WorkspaceTokenState } from './github/userSource.js';
import { GithubTokenBroker, type RecoverRevoke, type RevokeCause } from './github/tokenBroker.js';
import { createTokenJournal, type TokenJournal } from './github/tokenJournal.js';
import { revokeUserToken } from './github/userTokens.js';
import { auditRow } from './github/audit.js';
import { writeGithubFiles, writeGithubShim } from './github/filesWriter.js';
import { githubShimDir } from './github/containerEnv.js';
import { LEGACY_GITHUB_APP_SCOPE } from './vaultScopes.js';
import { mcpWorkspaceSocketDir, MCP_TCP_PORT } from './mcpSocket.js';
import { setGithubTokenHandlers } from './mcpServer.js';
import { logError } from './errorLog.js';
import type { GithubAccountIpcApi } from './githubIpc.js';
import type { GithubChange } from '../preload/githubTokenTypes.js';

const SWEEP_EVERY_MS = 60_000;
const TOKENS_PUSH_MS = 1_000;

/** What the broker needs from the desktop sign-in (IdentityService) and the client ID setting. */
export interface GithubSignIn {
  clientId(): Promise<string | null>;
  workspaceToken(): Promise<WorkspaceTokenResult>;
  workspaceTokenState(): Promise<{ state: WorkspaceTokenState; login: string | null }>;
}

let signIn: GithubSignIn | null = null;
let broker: GithubTokenBroker | null = null;
let access: GithubAccessService | null = null;
let secrets: ClientSecretStore | null = null;
let source: UserSource | null = null;
let journal: TokenJournal | null = null;

function broadcast(change: GithubChange): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
    try {
      w.webContents.send('github:changed', change);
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
    broadcast({ cause: 'tokens', workspaceId });
  }, TOKENS_PUSH_MS).unref?.();
}

/** ipc.ts hands over the sign-in once IdentityService exists. */
export function setGithubSignIn(s: GithubSignIn): void {
  signIn = s;
}

function clientId(): Promise<string | null> {
  return signIn?.clientId() ?? Promise.resolve(null);
}

function getClientSecrets(): ClientSecretStore {
  secrets ??= createClientSecretStore({
    vault,
    clientId,
    beforeChange: () => getGithubTokenBroker().revokeAll('client-secret'),
    onChanged: () => broadcast({ cause: 'readiness' })
  });
  return secrets;
}

function getJournal(): TokenJournal {
  journal ??= createTokenJournal(vault);
  return journal;
}

function getUserSource(): UserSource {
  source ??= createUserSource({
    clientId,
    journalAvailable: () => getJournal().available(),
    clientSecret: (id) => getClientSecrets().get(id),
    tokenState: () => signIn?.workspaceTokenState() ?? Promise.resolve({ state: 'signed-out' as const, login: null }),
    workspaceToken: () => signIn?.workspaceToken() ?? Promise.resolve({ ok: false as const, reason: 'signed-out' as const })
  });
  return source;
}

export function getGithubTokenBroker(): GithubTokenBroker {
  broker ??= new GithubTokenBroker({
    readWorkspace: readWorkspaceManifest,
    source: () => getUserSource().source(),
    journal: getJournal(),
    onTokensChanged: pushTokens,
    log: (e) => logError(auditRow(e))
  });
  return broker;
}

export function getGithubAccessService(): GithubAccessService {
  access ??= createGithubAccess({
    readManifest: readWorkspaceManifest,
    writeManifest: writeWorkspaceManifestGithubAccess,
    accessChanged: (id, next, prev) => void getGithubTokenBroker().accessChanged(id, next, prev),
    usage: (id) => getGithubTokenBroker().usage(id),
    onChanged: (workspaceId) => broadcast({ cause: 'access', workspaceId })
  });
  return access;
}

export function getGithubAccountService(): GithubAccountIpcApi {
  const s = getClientSecrets();
  return {
    readiness: () => getUserSource().readiness(),
    clientSecretStatus: () => s.status(),
    setClientSecret: (raw) => s.set(raw),
    clearClientSecret: () => s.clear()
  };
}

/** The sign-in or client ID changed: a new or removed base token ends every outstanding scoped token. */
export function githubSignInChanged(cause: RevokeCause | null): void {
  if (cause) void getGithubTokenBroker().revokeAll(cause);
  broadcast({ cause: 'readiness' });
}

const revokeJournaled: RecoverRevoke = async (id, token) => {
  const clientSecret = await getClientSecrets().get(id);
  if (!clientSecret) return 'no-secret';
  await revokeUserToken({ clientId: id, clientSecret }, token);
  return 'revoked';
};

/** Revoke what an earlier run left outstanding, answer `fleet/githubToken` / `fleet/githubRevoke` on the MCP listeners and run the 15-minute sweep. */
export function installGithubTokens(): void {
  const b = getGithubTokenBroker();
  // Reads the journal before any request can add to it; the revokes run in the background.
  void b.recover(revokeJournaled);
  setGithubTokenHandlers({ token: (id, p) => b.token(id, p), revoke: (id, p) => b.revokeToken(id, p), undelivered: (id, t) => b.revokeUndelivered(id, t) });
  setInterval(() => void b.sweep(), SWEEP_EVERY_MS).unref?.();
  void purgeLegacyAppKey();
}

/** Workspaces no longer mint App installation tokens; drop a stored App private key. */
async function purgeLegacyAppKey(): Promise<void> {
  try {
    if (await vault.isVaultAvailable()) await vault.deleteAllForWorkspace(LEGACY_GITHUB_APP_SCOPE);
  } catch (e) {
    logError({ source: 'main', type: 'github-app-key-purge', level: 'warn', message: String(e) });
  }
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
