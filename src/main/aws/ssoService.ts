// AWS IAM Identity Center sign-in: the device flow, the access token (vault
// scope identity:aws, never sent to the renderer), its silent refresh, and the
// base permission set's credentials (memory only). Pure: the vault, settings
// and AWS calls are injected.

import { AWS_IDENTITY_SCOPE } from '../vaultScopes.js';
import { AwsSsoError, type AwsSsoApi, type DeviceAuthorization, type OidcClient, type OidcToken } from './ssoApi.js';
import { isAwsConfigured, validateAwsSignInSettings } from './settings.js';
import { AwsSignInNeededError, type AwsBaseSession, type AwsBaseSessionSource, type AwsCredentials, type AwsSettings } from './types.js';
import type { AwsChange, AwsSettingsView, AwsSignInPoll, AwsSignInSettings, AwsSignInStart, AwsStatus } from '../../preload/awsTypes.js';

export const CLIENT_KEY = 'CLIENT';
export const TOKEN_KEY = 'TOKEN';
export const PROFILE_KEY = 'PROFILE';
/** Base credentials are reused until this long before they expire. */
export const BASE_EARLY_MS = 5 * 60_000;
/** The access token is refreshed this long before it expires. */
export const TOKEN_LEAD_MS = 5 * 60_000;
/** A registered client is replaced for a new sign-in this long before its secret expires. */
export const CLIENT_LEAD_MS = 24 * 3600_000;
/** Retry delay for a timer refresh that failed transiently. */
export const REFRESH_RETRY_MS = 60_000;
/** RFC 8628: each slow_down adds 5 s to the polling interval. */
export const SLOW_DOWN_STEP_MS = 5_000;
const MAX_WAIT_MS = 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

const NO_FLOW = 'No sign-in in progress.';
const CANCELLED = 'Sign-in was cancelled.';
const CODE_EXPIRED = 'The sign-in code expired. Start again.';
const EXPIRED_NOTICE = 'Your AWS sign-in ended. Sign in again.';
const NOT_CONFIGURED = 'not-configured: Fill in the AWS sign-in settings first.';

export interface AwsVault {
  isVaultAvailable(): Promise<boolean>;
  getSecret(scope: string, key: string): Promise<string | null>;
  setSecret(scope: string, key: string, value: string): Promise<void>;
  deleteSecret(scope: string, key: string): Promise<void>;
  deleteAllForWorkspace(scope: string): Promise<void>;
}

export interface AwsSsoServiceDeps {
  vault: AwsVault;
  api: AwsSsoApi;
  /** config.json `aws`, or null when absent. */
  settings(): Promise<AwsSettings | null>;
  /** Writes the sign-in fields, leaving `roles` as stored. */
  saveSettings(s: AwsSignInSettings): Promise<void>;
  now?: () => number;
  /** Refresh timer; returns a cancel. Default: an unref'd setTimeout. */
  schedule?: (fn: () => void, ms: number) => () => void;
}

export class AwsNotConfiguredError extends Error {
  constructor() {
    super(NOT_CONFIGURED);
    this.name = 'AwsNotConfiguredError';
  }
}

interface TokenRec extends OidcToken {
  /** The sign-in settings the token was issued under. */
  startUrl: string;
  region: string;
}
interface ProfileRec {
  username: string;
  /** End of the Identity Center session when known (no refresh token ⇒ the access token's expiry). */
  expiresAt: number | null;
}
interface Saved {
  token: TokenRec;
  profile: ProfileRec;
}
interface Pending {
  settings: AwsSignInSettings;
  client: OidcClient;
  auth: DeviceAuthorization;
  intervalMs: number;
  nextPollAt: number;
  inflight: boolean;
  finishing: boolean;
}
interface BaseCache {
  key: string;
  gen: number;
  credentials: AwsCredentials;
  username: string;
}

const isStr = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function parseJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function parseClient(raw: string | null): OidcClient | null {
  const o = parseJson(raw);
  if (!o || !isStr(o.clientId) || !isStr(o.clientSecret) || !isTime(o.clientSecretExpiresAt) || !isStr(o.region)) return null;
  return { clientId: o.clientId, clientSecret: o.clientSecret, clientSecretExpiresAt: o.clientSecretExpiresAt, region: o.region };
}

function parseToken(raw: string | null): TokenRec | null {
  const o = parseJson(raw);
  if (!o || !isStr(o.accessToken) || !isTime(o.expiresAt) || !isStr(o.startUrl) || !isStr(o.region)) return null;
  if (o.refreshToken !== undefined && !isStr(o.refreshToken)) return null;
  const t: TokenRec = { accessToken: o.accessToken, expiresAt: o.expiresAt, startUrl: o.startUrl, region: o.region };
  if (o.refreshToken) t.refreshToken = o.refreshToken;
  return t;
}

function parseProfile(raw: string | null): ProfileRec | null {
  const o = parseJson(raw);
  if (!o || !isStr(o.username) || !(o.expiresAt === null || isTime(o.expiresAt))) return null;
  return { username: o.username, expiresAt: o.expiresAt };
}

const ROLE_SESSION_RE = /^[\w+=,.@-]{2,64}$/;

/** The role session name from an `assumed-role/<role>/<session>` STS ARN, or null. */
export function usernameFromArn(arn: string): string | null {
  const m = /^arn:aws[\w-]*:sts::\d{12}:assumed-role\/[^/]+\/([^/]+)$/.exec(arn);
  return m && ROLE_SESSION_RE.test(m[1]) ? m[1] : null;
}

function httpsOrNull(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).protocol === 'https:' ? raw : null;
  } catch {
    return null;
  }
}

/** AwsSsoError messages are secret-free by contract; anything else is not echoed. */
function safeMessage(err: unknown): string {
  return err instanceof AwsSsoError ? err.message : 'unexpected error';
}

/** AWS refused the token, client or grant: signing in again is the only fix. */
function isDefinitive(err: unknown): boolean {
  return err instanceof AwsSsoError && ['expired', 'invalid-grant', 'invalid-client', 'unauthorized', 'denied'].includes(err.kind);
}

const sameSignIn = (t: TokenRec, s: AwsSignInSettings): boolean => t.startUrl === s.startUrl && t.region === s.ssoRegion;
const profileFor = (t: OidcToken, username: string): ProfileRec => ({ username, expiresAt: t.refreshToken ? null : t.expiresAt });

export class AwsSsoService implements AwsBaseSessionSource {
  private readonly vault: AwsVault;
  private readonly api: AwsSsoApi;
  private readonly settings: () => Promise<AwsSettings | null>;
  private readonly saveSettings: (s: AwsSignInSettings) => Promise<void>;
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => () => void;
  /** Used only while the vault is unavailable (sign-in lasts this run). */
  private readonly memory = new Map<string, string>();
  private pending: Pending | null = null;
  private notice: string | null = null;
  /** Bumped by sign-out, cancel, start and a completed sign-in: a sign-in
   *  save started under an older epoch is dropped. */
  private epoch = 0;
  /** Bumped whenever the signed-in session ends or changes: base credentials
   *  fetched under an older gen are not cached or returned. */
  private gen = 0;
  /** Serialises vault writes so a sign-out can't interleave with a save. */
  private chain: Promise<unknown> = Promise.resolve();
  private refreshing: Promise<Saved> | null = null;
  private base: BaseCache | null = null;
  private baseInflight: { key: string; p: Promise<AwsBaseSession> } | null = null;
  private cancelRefresh: (() => void) | null = null;
  private readonly listeners = new Set<(c: AwsChange) => void>();

  constructor(deps: AwsSsoServiceDeps) {
    this.vault = deps.vault;
    this.api = deps.api;
    this.settings = deps.settings;
    this.saveSettings = deps.saveSettings;
    this.now = deps.now ?? Date.now;
    this.schedule =
      deps.schedule ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return () => clearTimeout(t);
      });
  }

  onChange(fn: (c: AwsChange) => void): () => void {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  }

  private emit(c: AwsChange): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(c);
      } catch {
        // A listener's bug must not fail the action that fired it.
      }
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private persisted(): Promise<boolean> {
    return this.vault.isVaultAvailable();
  }

  private async get(key: string): Promise<string | null> {
    if (!(await this.persisted())) return this.memory.get(key) ?? null;
    return this.vault.getSecret(AWS_IDENTITY_SCOPE, key);
  }

  private async set(key: string, value: string): Promise<void> {
    if (!(await this.persisted())) this.memory.set(key, value);
    else await this.vault.setSecret(AWS_IDENTITY_SCOPE, key, value);
  }

  private async del(key: string): Promise<void> {
    this.memory.delete(key);
    if (await this.persisted()) await this.vault.deleteSecret(AWS_IDENTITY_SCOPE, key);
  }

  private async purge(): Promise<void> {
    this.memory.clear();
    if (await this.persisted()) await this.vault.deleteAllForWorkspace(AWS_IDENTITY_SCOPE);
  }

  /** Runs inside `serial`. */
  private async load(): Promise<Saved | null> {
    const token = parseToken(await this.get(TOKEN_KEY));
    if (!token) return null;
    const profile = parseProfile(await this.get(PROFILE_KEY));
    return profile ? { token, profile } : null;
  }

  /** Runs inside `serial`. TOKEN last: a TOKEN is never visible without its profile. */
  private async write(s: Saved): Promise<void> {
    await this.set(PROFILE_KEY, JSON.stringify(s.profile));
    await this.set(TOKEN_KEY, JSON.stringify(s.token));
  }

  private loaded(): Promise<Saved | null> {
    return this.serial(() => this.load());
  }

  private endSession(): void {
    this.gen++;
    this.base = null;
    this.baseInflight = null;
    this.cancelRefresh?.();
    this.cancelRefresh = null;
  }

  /** A registered client for `region`, registering a new one when needed. */
  private async ensureClient(region: string): Promise<OidcClient> {
    const c = parseClient(await this.serial(() => this.get(CLIENT_KEY)));
    if (c && c.region === region && this.now() < c.clientSecretExpiresAt - CLIENT_LEAD_MS) return c;
    const fresh = await this.api.registerClient(region);
    await this.serial(() => this.set(CLIENT_KEY, JSON.stringify(fresh)));
    return fresh;
  }

  private async dropClient(): Promise<void> {
    await this.serial(() => this.del(CLIENT_KEY));
  }

  private async signInSettings(): Promise<AwsSignInSettings | null> {
    const s = await this.settings();
    return isAwsConfigured(s) ? s : null;
  }

  // ---- status / settings -------------------------------------------------

  private async toStatus(saved: Saved | null, configured: boolean): Promise<AwsStatus> {
    return {
      configured,
      persisted: await this.persisted(),
      signedIn: saved !== null,
      username: saved?.profile.username ?? null,
      sessionExpiresAt: saved?.profile.expiresAt ?? null,
      notice: this.notice
    };
  }

  /** The stored sign-in if it belongs to the current settings and hasn't run out. */
  private usable(s: Saved | null, settings: AwsSignInSettings | null): Saved | null {
    if (!s || !settings || !sameSignIn(s.token, settings)) return null;
    if (!s.token.refreshToken && this.now() >= s.token.expiresAt) return null;
    return s;
  }

  /** `refresh` checks the session with AWS (fetching base credentials). */
  async status(opts: { refresh?: boolean } = {}): Promise<AwsStatus> {
    const settings = await this.signInSettings();
    let saved = this.usable(await this.loaded(), settings);
    if (saved && opts.refresh) {
      try {
        await this.baseSession();
        if (this.notice !== EXPIRED_NOTICE) this.notice = null;
      } catch (err) {
        if (!(err instanceof AwsSignInNeededError)) this.notice = `Couldn't check your AWS session (${safeMessage(err)}).`;
      }
      saved = this.usable(await this.loaded(), settings);
    }
    return this.toStatus(saved, settings !== null);
  }

  async getSettings(): Promise<AwsSettingsView> {
    const s = await this.settings();
    return {
      startUrl: s?.startUrl ?? '',
      ssoRegion: s?.ssoRegion ?? '',
      baseAccountId: s?.baseAccountId ?? '',
      basePermissionSet: s?.basePermissionSet ?? '',
      roles: (s?.roles ?? []).map((r) => ({ ...r }))
    };
  }

  /** Validates and saves the sign-in fields. A new start URL or region signs
   *  out; a new base account or permission set drops the cached base credentials. */
  async putSettings(raw: unknown): Promise<AwsSettingsView> {
    const next = validateAwsSignInSettings(raw);
    const prev = await this.settings();
    await this.saveSettings(next);
    if (!prev || prev.startUrl !== next.startUrl || prev.ssoRegion !== next.ssoRegion) {
      await this.dropSignIn();
    } else if (prev.baseAccountId !== next.baseAccountId || prev.basePermissionSet !== next.basePermissionSet) {
      this.gen++;
      this.base = null;
      this.baseInflight = null;
    }
    return this.getSettings();
  }

  private async dropSignIn(): Promise<void> {
    this.pending = null;
    this.epoch++;
    this.endSession();
    const had = await this.serial(async () => {
      const was = (await this.load()) !== null;
      await this.del(TOKEN_KEY);
      await this.del(PROFILE_KEY);
      return was;
    });
    if (had) this.emit({ cause: 'sign-out' });
  }

  // ---- device flow -------------------------------------------------------

  async signInStart(): Promise<AwsSignInStart> {
    const settings = await this.signInSettings();
    if (!settings) throw new AwsNotConfiguredError();
    let client: OidcClient;
    let auth: DeviceAuthorization;
    try {
      client = await this.ensureClient(settings.ssoRegion);
      try {
        auth = await this.api.startDeviceAuthorization(settings.ssoRegion, client, settings.startUrl);
      } catch (err) {
        if (!(err instanceof AwsSsoError && err.kind === 'invalid-client')) throw err;
        await this.dropClient();
        client = await this.ensureClient(settings.ssoRegion);
        auth = await this.api.startDeviceAuthorization(settings.ssoRegion, client, settings.startUrl);
      }
    } catch (err) {
      throw new Error(`Couldn't start the AWS sign-in (${safeMessage(err)}).`);
    }
    const verificationUri = httpsOrNull(auth.verificationUri);
    if (!verificationUri) throw new Error("Couldn't start the AWS sign-in (AWS returned an invalid sign-in page).");
    this.epoch++;
    const intervalMs = Math.max(1000, auth.intervalMs);
    this.pending = { settings, client, auth, intervalMs, nextPollAt: this.now() + intervalMs, inflight: false, finishing: false };
    this.notice = null;
    return {
      userCode: auth.userCode,
      verificationUri,
      verificationUriComplete: httpsOrNull(auth.verificationUriComplete),
      expiresAt: auth.expiresAt,
      intervalMs: this.waitFor(this.pending, intervalMs)
    };
  }

  private waitFor(p: Pending, ms: number): number {
    return Math.max(0, Math.min(ms, MAX_WAIT_MS, p.auth.expiresAt - this.now()));
  }

  /** One step of the flow. Never polls faster than the interval, and at most
   *  one request is in flight. */
  async signInPoll(): Promise<AwsSignInPoll> {
    const p = this.pending;
    if (!p) return { state: 'error', message: NO_FLOW };
    if (p.inflight || p.finishing) return { state: 'pending', intervalMs: this.waitFor(p, p.intervalMs) };
    const now = this.now();
    if (now >= p.auth.expiresAt) {
      this.pending = null;
      return { state: 'error', message: CODE_EXPIRED };
    }
    if (now < p.nextPollAt) return { state: 'pending', intervalMs: this.waitFor(p, p.nextPollAt - now) };

    p.inflight = true;
    let token: OidcToken;
    try {
      token = await this.api.createToken(p.settings.ssoRegion, p.client, { grant: 'device', deviceCode: p.auth.deviceCode });
    } catch (err) {
      if (this.pending !== p) return { state: 'error', message: CANCELLED };
      const kind = err instanceof AwsSsoError ? err.kind : 'unexpected';
      if (kind === 'pending' || kind === 'slow-down' || kind === 'network') {
        if (kind === 'slow-down') p.intervalMs += SLOW_DOWN_STEP_MS;
        p.nextPollAt = this.now() + p.intervalMs;
        return { state: 'pending', intervalMs: this.waitFor(p, p.intervalMs) };
      }
      this.pending = null;
      if (kind === 'expired') return { state: 'error', message: CODE_EXPIRED };
      if (kind === 'denied') return { state: 'error', message: 'The sign-in was denied.' };
      if (kind === 'invalid-client') await this.dropClient();
      return { state: 'error', message: `AWS sign-in failed (${safeMessage(err)}).` };
    } finally {
      p.inflight = false;
    }
    if (this.pending !== p) return { state: 'error', message: CANCELLED };

    p.finishing = true;
    try {
      return await this.finishSignIn(p.settings, token);
    } finally {
      if (this.pending === p) this.pending = null;
    }
  }

  private async finishSignIn(settings: AwsSignInSettings, t: OidcToken): Promise<AwsSignInPoll> {
    const epoch = this.epoch;
    let credentials: AwsCredentials;
    let username: string | null;
    try {
      credentials = await this.api.getRoleCredentials(settings.ssoRegion, t.accessToken, settings.baseAccountId, settings.basePermissionSet);
      username = usernameFromArn(await this.api.callerArn(settings.ssoRegion, credentials));
    } catch (err) {
      if (epoch !== this.epoch) return { state: 'error', message: CANCELLED };
      return {
        state: 'error',
        message: `Signed in, but getting credentials for permission set ${settings.basePermissionSet} in account ${settings.baseAccountId} failed (${safeMessage(err)}). Check the sign-in settings.`
      };
    }
    if (epoch !== this.epoch) return { state: 'error', message: CANCELLED };
    if (!username) return { state: 'error', message: "Signed in, but couldn't read your Identity Center username." };
    const token: TokenRec = { ...t, startUrl: settings.startUrl, region: settings.ssoRegion };
    const saved: Saved = { token, profile: profileFor(t, username) };
    const saveEpoch = ++this.epoch;
    const ok = await this.serial(async () => {
      if (saveEpoch !== this.epoch) return false;
      await this.write(saved);
      return true;
    });
    if (!ok) return { state: 'error', message: CANCELLED };
    // A sign-out or settings change queued behind the write has deleted it.
    if ((await this.loaded())?.token.accessToken !== token.accessToken) return { state: 'error', message: CANCELLED };
    this.endSession();
    this.base = { key: baseKey(settings), gen: this.gen, credentials, username };
    this.scheduleRefresh(saved);
    this.emit({ cause: 'sign-in' });
    return { state: 'done', status: await this.toStatus(saved, true) };
  }

  signInCancel(): void {
    this.pending = null;
    this.epoch++;
  }

  /** Forgets the sign-in and the registered client on this computer. */
  async signOut(): Promise<void> {
    this.pending = null;
    this.notice = null;
    this.epoch++;
    this.endSession();
    const had = await this.serial(async () => {
      const was = (await this.load()) !== null;
      await this.purge();
      return was;
    });
    if (had) this.emit({ cause: 'sign-out' });
  }

  // ---- token refresh -----------------------------------------------------

  /** App start: schedule the access token's refresh. */
  async startRefresh(): Promise<void> {
    const s = await this.loaded();
    if (s) this.scheduleRefresh(s);
  }

  private scheduleRefresh(s: Saved): void {
    // Without a refresh token the timer fires at expiry, so the sign-out shows on time.
    const at = s.token.refreshToken ? s.token.expiresAt - TOKEN_LEAD_MS : s.token.expiresAt;
    this.armRefresh(at - this.now());
  }

  private armRefresh(ms: number): void {
    this.cancelRefresh?.();
    this.cancelRefresh = this.schedule(() => void this.refreshIfDue(), Math.min(MAX_TIMER_MS, Math.max(0, ms)));
  }

  /** Re-arms itself until the token is replaced or the session ends. */
  private async refreshIfDue(): Promise<void> {
    let s: Saved | null;
    try {
      s = await this.loaded();
    } catch {
      this.armRefresh(REFRESH_RETRY_MS);
      return;
    }
    if (!s) return;
    if (this.now() < s.token.expiresAt - TOKEN_LEAD_MS) return this.scheduleRefresh(s);
    try {
      const next = await this.refresh(s);
      if (next.token.accessToken === s.token.accessToken) this.armRefresh(REFRESH_RETRY_MS);
    } catch (err) {
      if (!(err instanceof AwsSignInNeededError)) this.armRefresh(REFRESH_RETRY_MS);
    }
  }

  /** One refresh at a time. Resolves to the pair to use now; throws
   *  AwsSignInNeededError once the session has ended (and is cleared). */
  private refresh(s: Saved, force = false): Promise<Saved> {
    this.refreshing ??= this.refreshNow(s, force).finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  private async refreshNow(stale: Saved, force: boolean): Promise<Saved> {
    const cur = await this.loaded();
    if (!cur) throw new AwsSignInNeededError();
    // A caller holding an older pair must not spend a refresh token twice.
    if (cur.token.accessToken !== stale.token.accessToken) return cur;
    const expired = this.now() >= cur.token.expiresAt;
    const rt = cur.token.refreshToken;
    const client = parseClient(await this.serial(() => this.get(CLIENT_KEY)));
    const clientOk = !!client && client.region === cur.token.region && this.now() < client.clientSecretExpiresAt;
    if (!rt || !client || !clientOk) {
      if (expired || force) return this.expire(cur);
      return cur;
    }
    let t: OidcToken;
    try {
      t = await this.api.createToken(cur.token.region, client, { grant: 'refresh', refreshToken: rt });
    } catch (err) {
      if (isDefinitive(err)) return this.expire(cur);
      if (expired || force) throw err instanceof AwsSsoError ? err : new AwsSsoError('unexpected', 'AWS token refresh failed.');
      return cur;
    }
    const next: Saved = {
      token: { accessToken: t.accessToken, expiresAt: t.expiresAt, refreshToken: t.refreshToken ?? rt, startUrl: cur.token.startUrl, region: cur.token.region },
      profile: { ...cur.profile, expiresAt: null }
    };
    const ok = await this.serial(async () => {
      if ((await this.load())?.token.accessToken !== cur.token.accessToken) return false;
      await this.write(next);
      return true;
    });
    if (!ok) {
      const now = await this.loaded();
      if (!now) throw new AwsSignInNeededError();
      return now;
    }
    this.scheduleRefresh(next);
    this.emit({ cause: 'token-refreshed' });
    return next;
  }

  /** Clears the sign-in if `s` is still the stored one, then throws. */
  private async expire(s: Saved): Promise<never> {
    const cleared = await this.serial(async () => {
      if ((await this.load())?.token.accessToken !== s.token.accessToken) return false;
      await this.del(TOKEN_KEY);
      await this.del(PROFILE_KEY);
      return true;
    });
    if (cleared) {
      this.endSession();
      this.notice = EXPIRED_NOTICE;
      this.emit({ cause: 'expired' });
    }
    throw new AwsSignInNeededError();
  }

  // ---- base session ------------------------------------------------------

  async baseSession(): Promise<AwsBaseSession> {
    const settings = await this.signInSettings();
    if (!settings) throw new AwsSignInNeededError();
    const key = baseKey(settings);
    const c = this.base;
    if (c && c.key === key && c.gen === this.gen && this.now() < c.credentials.expiration - BASE_EARLY_MS) {
      return { credentials: { ...c.credentials }, username: c.username };
    }
    if (this.baseInflight?.key !== key) {
      const p = this.fetchBase(settings, key).finally(() => {
        if (this.baseInflight?.p === p) this.baseInflight = null;
      });
      this.baseInflight = { key, p };
    }
    return this.baseInflight.p;
  }

  private async fetchBase(settings: AwsSignInSettings, key: string): Promise<AwsBaseSession> {
    const gen = this.gen;
    let s = await this.loaded();
    if (!s || !sameSignIn(s.token, settings)) throw new AwsSignInNeededError();
    // Also clears (and pushes `expired` for) a token that ran out with no refresh token.
    if (this.now() >= s.token.expiresAt - TOKEN_LEAD_MS) s = await this.refresh(s);
    const get = (t: Saved) => this.api.getRoleCredentials(settings.ssoRegion, t.token.accessToken, settings.baseAccountId, settings.basePermissionSet);
    let credentials: AwsCredentials;
    try {
      credentials = await get(s);
    } catch (err) {
      if (!(err instanceof AwsSsoError && err.kind === 'unauthorized')) throw err;
      let next = await this.refresh(s, true);
      // Joined an unforced refresh that kept the token: force one of our own.
      if (next.token.accessToken === s.token.accessToken) next = await this.refresh(s, true);
      if (next.token.accessToken === s.token.accessToken) return this.expire(s);
      s = next;
      credentials = await get(s);
    }
    // Signed out, signed in again, or settings changed meanwhile.
    if (gen !== this.gen) throw new AwsSignInNeededError();
    this.base = { key, gen, credentials, username: s.profile.username };
    return { credentials: { ...credentials }, username: s.profile.username };
  }
}

function baseKey(s: AwsSignInSettings): string {
  return `${s.startUrl}\n${s.ssoRegion}\n${s.baseAccountId}\n${s.basePermissionSet}`;
}
