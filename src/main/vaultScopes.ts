// Vault scope naming for host-only secrets (#444). Pure — no electron — so it
// unit-tests in isolation.
//
// Loadout-source tokens live in the same secrets.enc as workspace env and
// endpoint keys, under `loadout-source:<normalised base>` / `TOKEN`. The
// renderer may WRITE one (loadouts:addSource / loadouts:setSourceCredential)
// but must never read one back; the vault:* IPC takes no raw scope, only a
// key plus a workspace id checked by assertRendererWorkspaceId.

export const SOURCE_VAULT_PREFIX = 'loadout-source:';
export const SOURCE_VAULT_KEY = 'TOKEN';
/** Scope prefix of a model endpoint's API key (endpoints.ts). */
export const ENDPOINT_VAULT_PREFIX = 'endpoint:';
/** Scope prefix of a signed-in identity's bag (identity/identityService.ts).
 *  Host-only: the renderer sees AccountStatus via identity:* IPC instead. */
export const IDENTITY_VAULT_PREFIX = 'identity:';
/** The GitHub sign-in bag: keys TOKEN (OAuth token) and PROFILE (JSON). */
export const GITHUB_IDENTITY_SCOPE = `${IDENTITY_VAULT_PREFIX}github`;
/** The AWS Identity Center sign-in bag: keys CLIENT, TOKEN, PROFILE (JSON). */
export const AWS_IDENTITY_SCOPE = `${IDENTITY_VAULT_PREFIX}aws`;
/** The GitHub App's client secret: key CLIENT_SECRET (JSON { clientId, secret }). Apart from
 *  identity:github so sign-out, which purges that scope, can still revoke workspace tokens. */
export const GITHUB_CLIENT_SECRET_SCOPE = `${IDENTITY_VAULT_PREFIX}github-client`;
export const GITHUB_CLIENT_SECRET_KEY = 'CLIENT_SECRET';
/** Workspace user tokens issued and not yet revoked: key TOKENS (JSON { <sha256>: entry }).
 *  Revoked at the next start (github/tokenJournal.ts). */
export const GITHUB_OUTSTANDING_SCOPE = `${IDENTITY_VAULT_PREFIX}github-outstanding`;
export const GITHUB_OUTSTANDING_KEY = 'TOKENS';
/** No longer written; purged at start. */
export const LEGACY_GITHUB_APP_SCOPE = `${IDENTITY_VAULT_PREFIX}github-app`;
/** Scope prefix of the store's own credentials. Host-only. */
export const STORE_VAULT_PREFIX = 'store:';
/** The managed Postgres container's bag: key APP_PASSWORD (the fleet_app role's password). */
export const MANAGED_STORE_SCOPE = `${STORE_VAULT_PREFIX}managed`;
export const MANAGED_STORE_PASSWORD_KEY = 'APP_PASSWORD';
/** App-level vault: root env values and per-key metadata. Host-only. */
export const APP_VAULT_PREFIX = 'app:';
export const APP_ENV_SCOPE = `${APP_VAULT_PREFIX}env`;
export const APP_INDEX_SCOPE = `${APP_VAULT_PREFIX}index`;

/**
 * Every vault scope prefix that names a non-workspace bag. A workspace's id is
 * its vault scope (resolveWorkspaceEnv injects that bag into the workspace's
 * env), so a workspace may never be created under one of these.
 */
export const RESERVED_VAULT_PREFIXES: readonly string[] = [SOURCE_VAULT_PREFIX, ENDPOINT_VAULT_PREFIX, IDENTITY_VAULT_PREFIX, STORE_VAULT_PREFIX, APP_VAULT_PREFIX];

export function sourceVaultScope(normalisedBase: string): string {
  return `${SOURCE_VAULT_PREFIX}${normalisedBase}`;
}

/**
 * Throw unless a renderer-supplied workspace id is safe to use as a vault
 * scope: a non-empty primitive string with no `:` (so it can never collide
 * with a reserved `<kind>:` scope) and no reserved prefix. ULID format is not
 * required — tests, mock mode and e2e use other ids.
 */
export function assertRendererWorkspaceId(id: unknown): asserts id is string {
  if (typeof id !== 'string' || !id) throw new Error('workspace id must be a non-empty string');
  if (id === '__proto__' || id.includes(':') || RESERVED_VAULT_PREFIXES.some((p) => id.startsWith(p))) {
    throw new Error('workspace id may not be "__proto__", contain ":", or use a reserved vault prefix');
  }
}

/**
 * Throw when a vault scope used to read/write a secret is one of the reserved
 * (non-workspace) bags — `loadout-source:`, `endpoint:`, `identity:`, `store:` or `app:` — rather than an
 * actual workspace id. `vault.resolveWorkspaceEnv` applies this before
 * injecting a vault bag into a workspace's env; any other main-process call site that
 * takes a caller-influenced scope and hands its secrets somewhere (a script
 * step, a log, a response) should apply the same backstop (#444 final review
 * M6: the automation runner's script-secret lookup did not).
 */
export function assertNotReservedVaultScope(scope: string): void {
  if (RESERVED_VAULT_PREFIXES.some((p) => scope.startsWith(p))) {
    throw new Error('refusing to resolve a reserved vault scope');
  }
}
