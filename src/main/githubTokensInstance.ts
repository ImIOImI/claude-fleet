// Workspace GitHub tokens wired to the desktop sign-in, the vault, the
// manifests, the per-workspace MCP dirs and the MCP listeners, plus agent
// access requests (the popup) and the visibility and coverage caches.

import { app, BrowserWindow, Notification } from 'electron';
import * as vault from './vault.js';
import { listWorkspaceManifests, readWorkspaceManifest, writeWorkspaceManifestGithubAccess } from './workspaces.js';
import { readInventory } from './sessions.js';
import { GithubAccessRequests, type AccessRequestWorkspace, type AskParams } from './github/accessRequests.js';
import { createRuleCoverage, fetchRepoVisibility, listOwnerRepos, OwnerReposCache, RepoVisibilityCache } from './github/repoVisibility.js';
import { githubClientIdKind } from '../preload/githubClientId.js';
import type { GithubAccessIpcApi } from './githubIpc.js';
import { createGithubAccess, type GithubAccessService } from './githubAccess.js';
import { createClientSecretStore, type ClientSecretStore } from './github/clientSecret.js';
import { createUserSource, type UserSource, type WorkspaceTokenResult, type WorkspaceTokenState } from './github/userSource.js';
import { GithubTokenBroker, type RecoverRevoke, type RevokeCause } from './github/tokenBroker.js';
import { createTokenJournal, type TokenJournal } from './github/tokenJournal.js';
import { revokeUserToken } from './github/userTokens.js';
import { createAppPermissionCheck, fetchUserInstallations, type AppPermissionCheck } from './github/appPermissions.js';
import { accessAuditRow, auditRow } from './github/audit.js';
import { writeGithubFiles, writeGithubShim } from './github/filesWriter.js';
import { githubShimDir } from './github/containerEnv.js';
import { LEGACY_GITHUB_APP_SCOPE } from './vaultScopes.js';
import { mcpWorkspaceSocketDir, MCP_TCP_PORT } from './mcpSocket.js';
import { setGithubTokenHandlers } from './mcpServer.js';
import { logError } from './errorLog.js';
import { getGithubTokenLifetimeConfig, setGithubTokenLifetimeConfig } from './config.js';
import { getCredentialLifetimes } from './credentialLifetimeInstance.js';
import type { GithubAccountIpcApi } from './githubIpc.js';
import { resolveGithubTokenLifetime, type GithubAccessRequestView, type GithubChange, type GithubReadiness, type GithubTokenLifetimeView, type RepoVisibility } from '../preload/githubTokenTypes.js';

const SWEEP_EVERY_MS = 60_000;
const TOKENS_PUSH_MS = 1_000;

/** What the broker needs from the desktop sign-in (IdentityService) and the client ID setting. */
export interface GithubSignIn {
  clientId(): Promise<string | null>;
  workspaceToken(): Promise<WorkspaceTokenResult>;
  workspaceTokenState(): Promise<{ state: WorkspaceTokenState; login: string | null; appChanged?: true }>;
}

let signIn: GithubSignIn | null = null;
let broker: GithubTokenBroker | null = null;
let access: GithubAccessService | null = null;
let secrets: ClientSecretStore | null = null;
let source: UserSource | null = null;
let journal: TokenJournal | null = null;
let requests: GithubAccessRequests | null = null;
let permissionCheck: AppPermissionCheck | null = null;
let accessWritten: () => void = () => undefined;

const visibilityCache = new RepoVisibilityCache({ onChange: (repo, _prev, next) => void getGithubTokenBroker().visibilityChanged(repo, next) });
const ownerCache = new OwnerReposCache({ visibility: visibilityCache });
const repoVisibility = (repo: string): Promise<RepoVisibility> =>
  visibilityCache.get(repo, () => getUserSource().withBaseToken((t) => fetchRepoVisibility(t, repo)));
const ruleCoverage = createRuleCoverage({ cache: ownerCache, list: (owner) => getUserSource().withBaseToken((t, login) => listOwnerRepos(t, owner, login)) });

/** ipc.ts: every GitHub access write changes workspace:list rows. */
export function setGithubAccessWrittenHook(fn: () => void): void {
  accessWritten = fn;
}

/** Whether a GitHub App sign-in is set up (D225): containers created now get GITHUB_TOKEN/GH_TOKEN stripped. */
export async function githubAppSignInConfigured(): Promise<boolean> {
  const id = await clientId();
  return !!id && githubClientIdKind(id) === 'github-app';
}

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
    onChanged: () => {
      permissionCheck?.invalidate();
      broadcast({ cause: 'readiness' });
    }
  });
  return secrets;
}

function getPermissionCheck(): AppPermissionCheck {
  permissionCheck ??= createAppPermissionCheck({
    installations: () => getUserSource().withBaseToken((t) => fetchUserInstallations(t)),
    accesses: async () => (await listWorkspaceManifests()).filter((m) => (m.kind ?? 'container') === 'container').map((m) => m.githubAccess),
    onUpdated: () => broadcast({ cause: 'readiness' }),
    onError: (e) =>
      logError({
        source: 'main',
        level: 'warn',
        type: 'github-app-permissions',
        // GithubScopeError and the readiness messages are token-free; nothing else is echoed.
        message: e instanceof Error && e.name === 'GithubScopeError' ? e.message.slice(0, 160) : 'installation permissions check failed'
      })
  });
  return permissionCheck;
}

/** Readiness plus, when ready, cached warnings about installation permissions the rules need. */
async function readinessWithPermissions(): Promise<GithubReadiness> {
  const r = await getUserSource().readiness();
  if (!r.ok) return r;
  const warnings = await getPermissionCheck().warnings().catch(() => []);
  return warnings.length ? { ...r, permissionWarnings: warnings } : r;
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
    log: (e) => logError(auditRow(e)),
    requests: {
      recentlyDenied: (id, repo) => getAccessRequests().recentlyDenied(id, repo),
      takeLifetime: (id, repo, minutes) => getAccessRequests().takeLifetime(id, repo, minutes)
    },
    lifetime: (id) => getGithubAccessService().lifetime(id),
    shortLifetimeSeconds: (id) => getCredentialLifetimes().seconds(id, 'github'),
    // A short test lifetime can fall due between sweep ticks; sweep for it on time.
    scheduleSweep: (at) => {
      const ms = at - Date.now();
      if (ms < SWEEP_EVERY_MS) setTimeout(() => void getGithubTokenBroker().sweep(), Math.max(0, ms) + 50).unref?.();
    },
    visibility: repoVisibility,
    peekVisibility: (repo) => visibilityCache.peek(repo)
  });
  return broker;
}

function sendAll(channel: string, payload: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (w.isDestroyed() || w.webContents.isDestroyed()) continue;
    try {
      w.webContents.send(channel, payload);
    } catch {
      /* mid-teardown */
    }
  }
}

const liveNotifications: Notification[] = [];
/** The modal shows in every window; the OS notification only when none is focused. */
function notifyRequest(req: GithubAccessRequestView): void {
  if (BrowserWindow.getAllWindows().some((w) => w.isFocused()) || !Notification.isSupported()) return;
  const n = new Notification({
    title: 'GitHub access request',
    body: `${req.workspaceName}${req.tabName ? ` (${req.tabName})` : ''} wants ${req.repo} for ${req.op}`
  });
  n.on('click', () => {
    const w = BrowserWindow.getAllWindows().find((x) => !x.isDestroyed());
    if (!w) return;
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  });
  n.on('close', () => {
    const i = liveNotifications.indexOf(n);
    if (i >= 0) liveNotifications.splice(i, 1);
  });
  liveNotifications.push(n);
  if (liveNotifications.length > 20) liveNotifications.shift();
  n.show();
}

const asRequestWorkspace = (m: { id: string; kind?: string; name?: string; githubAccess?: AccessRequestWorkspace['githubAccess'] }): AccessRequestWorkspace => ({
  id: m.id,
  kind: m.kind ?? 'container',
  name: m.name ?? m.id,
  githubAccess: m.githubAccess
});

export function getAccessRequests(): GithubAccessRequests {
  requests ??= new GithubAccessRequests({
    readWorkspace: async (id) => {
      const m = await readWorkspaceManifest(id);
      return m ? asRequestWorkspace(m) : null;
    },
    listWorkspaces: async () => (await listWorkspaceManifests()).map(asRequestWorkspace),
    updateWorkspace: async (id, fn) => {
      const m = await getGithubAccessService().updateAccess(id, (cur) => fn(asRequestWorkspace(cur)));
      return m ? asRequestWorkspace(m) : null;
    },
    visibility: repoVisibility,
    login: async () => (await getUserSource().readiness()).login,
    tabName: async (id, session) => (await readInventory(id)).sessions.find((x) => x.id === session)?.name ?? null,
    // updateAccess already revoked what the new rules don't cover and pushed the change.
    accessChanged: () => undefined,
    onPendingChanged: (list) => sendAll('github:accessRequests', list),
    onNewRequest: notifyRequest,
    log: (e) => logError(accessAuditRow(e)),
    lifetime: (id) => getGithubAccessService().lifetime(id)
  });
  return requests;
}

export function getGithubAccessService(): GithubAccessService {
  access ??= createGithubAccess({
    readManifest: readWorkspaceManifest,
    writeManifest: writeWorkspaceManifestGithubAccess,
    accessChanged: (id, next) => void getGithubTokenBroker().accessChanged(id, next),
    usage: (id) => getGithubTokenBroker().usage(id),
    globalLifetime: getGithubTokenLifetimeConfig,
    onChanged: (workspaceId) => {
      broadcast({ cause: 'access', workspaceId });
      accessWritten();
    }
  });
  return access;
}

/** Everything github:* serves about workspace access. */
export function getGithubAccessIpc(): GithubAccessIpcApi {
  const a = getGithubAccessService();
  return {
    setWorkspaceAccess: (id, acc, opened) => a.setWorkspaceAccess(id, acc, opened),
    workspaceAccess: (id) => a.workspaceAccess(id),
    accessRequests: () => getAccessRequests().pending(),
    answerAccessRequest: (id, answer) => getAccessRequests().answer(id, answer as never),
    revokeGrant: (id, grantId) => getAccessRequests().revokeGrant(id, grantId),
    ruleCoverage,
    setWorkspaceTokenLifetime: (id, v) => a.setWorkspaceTokenLifetime(id, v),
    workspaceTokenLifetime: (id) => a.workspaceTokenLifetime(id)
  };
}

/** The signed-in GitHub login, for access-request audits and grants; null when signed out. */
export async function signedInLogin(): Promise<string | null> {
  return (await getUserSource().readiness()).login;
}

async function globalLifetimeView(): Promise<GithubTokenLifetimeView> {
  const global = await getGithubTokenLifetimeConfig();
  return { global, effective: resolveGithubTokenLifetime(global, undefined) };
}

export function getGithubAccountService(): GithubAccountIpcApi {
  const s = getClientSecrets();
  return {
    readiness: readinessWithPermissions,
    clientSecretStatus: () => s.status(),
    setClientSecret: (raw) => s.set(raw),
    clearClientSecret: () => s.clear(),
    tokenLifetime: globalLifetimeView,
    setTokenLifetime: async (v) => {
      await setGithubTokenLifetimeConfig(v);
      broadcast({ cause: 'readiness' });
      return globalLifetimeView();
    }
  };
}

/** The sign-in or client ID changed: a new or removed base token ends every outstanding scoped token. */
export function githubSignInChanged(cause: RevokeCause | null): void {
  if (cause) {
    void getGithubTokenBroker().revokeAll(cause);
    permissionCheck?.invalidate();
  }
  broadcast({ cause: 'readiness' });
}

/** Best-effort revoke of a sign-in's base token with the secret saved for its client ID. Logs the outcome, never the token. */
export async function revokeGithubBaseToken(id: string, token: string): Promise<void> {
  let outcome = 'revoked';
  try {
    const clientSecret = await getClientSecrets().get(id);
    if (clientSecret) await revokeUserToken({ clientId: id, clientSecret }, token);
    else outcome = 'no-secret';
  } catch (e) {
    outcome = e instanceof Error && e.name === 'GithubScopeError' ? e.message.slice(0, 160) : 'error';
  }
  logError({ source: 'main', level: outcome === 'revoked' ? 'info' : 'warn', type: 'github-sign-in-revoke', message: `client ID changed; old sign-in ${outcome}` });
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
  const req = getAccessRequests();
  setGithubTokenHandlers({
    token: (id, p) => b.tokenOrAsk(id, p),
    revoke: (id, p) => b.revokeToken(id, p),
    undelivered: (id, t) => b.revokeUndelivered(id, t),
    ask: async (id, p) => {
      const r = await req.ask(id, p as AskParams);
      return r.granted ? { granted: true, expiresAt: r.expiresAt === null ? null : new Date(r.expiresAt).toISOString() } : { granted: false, message: r.message };
    }
  });
  void req.restore().catch((e: unknown) => logError({ source: 'main', type: 'github-grants-restore', level: 'warn', message: String(e) }));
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

/** The workspace was removed: revoke its outstanding tokens and drop its pending requests. */
export function forgetGithubWorkspace(id: string): void {
  void getGithubTokenBroker().forgetWorkspace(id);
  getAccessRequests().forgetWorkspace(id);
}

/** Best-effort rewrite of one container workspace's gh-cred.cjs and the shared gh shim. */
export function refreshGithubFiles(id: string): void {
  const userData = app.getPath('userData');
  Promise.all([writeGithubFiles(mcpWorkspaceSocketDir(userData, id), { tcpPort: MCP_TCP_PORT }), writeGithubShim(githubShimDir(userData))]).catch(
    (e: unknown) => logError({ source: 'main', type: 'github-files-write', level: 'warn', message: String(e), workspaceId: id })
  );
}
