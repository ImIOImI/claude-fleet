import { describe, expect, it, vi } from 'vitest';
import { AwsSsoService, BASE_EARLY_MS, CLIENT_KEY, PROFILE_KEY, REFRESH_RETRY_MS, TOKEN_KEY, TOKEN_LEAD_MS, usernameFromArn, type AwsVault } from './ssoService.js';
import { AwsSsoError, type AwsSsoApi, type OidcClient, type OidcToken, type TokenRequest } from './ssoApi.js';
import { AwsSignInNeededError, type AwsCredentials, type AwsSettings } from './types.js';
import { AWS_IDENTITY_SCOPE } from '../vaultScopes.js';
import type { AwsChange, AwsSignInSettings } from '../../preload/awsTypes.js';

const SETTINGS: AwsSettings = {
  startUrl: 'https://d-123.awsapps.com/start',
  ssoRegion: 'us-east-1',
  baseAccountId: '111122223333',
  basePermissionSet: 'FleetWorkspaceBase',
  roles: [{ name: 'tf-plan-dev', roleArn: 'arn:aws:iam::444455556666:role/fleet-ws-plan', region: 'us-east-1', durationSec: 3600 }]
};
const HOUR = 3600_000;
const SECRETS = ['ACCESS-1', 'ACCESS-2', 'ACCESS-3', 'REFRESH-1', 'REFRESH-2', 'CLIENT-SECRET', 'DEVICE-CODE', 'AKIABASE', 'BASE-SECRET', 'BASE-SESSION'];

class FakeVault implements AwsVault {
  data = new Map<string, string>();
  available = true;
  async isVaultAvailable() {
    return this.available;
  }
  async getSecret(scope: string, key: string) {
    return this.data.get(`${scope}/${key}`) ?? null;
  }
  async setSecret(scope: string, key: string, value: string) {
    this.data.set(`${scope}/${key}`, value);
  }
  async deleteSecret(scope: string, key: string) {
    this.data.delete(`${scope}/${key}`);
  }
  async deleteAllForWorkspace(scope: string) {
    for (const k of [...this.data.keys()]) if (k.startsWith(`${scope}/`)) this.data.delete(k);
  }
  raw(key: string) {
    return this.data.get(`${AWS_IDENTITY_SCOPE}/${key}`) ?? null;
  }
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}

function setup(opts: { settings?: AwsSettings | null } = {}) {
  let now = 1_000_000;
  const clock = { now: () => now, advance: (ms: number) => (now += ms) };
  const vault = new FakeVault();
  let settings: AwsSettings | null = opts.settings === undefined ? structuredClone(SETTINGS) : opts.settings;
  const saveSettings = vi.fn(async (s: AwsSignInSettings) => {
    settings = { ...s, roles: settings?.roles ?? [] };
  });
  const tokenQueue: Array<() => Promise<OidcToken>> = [];
  const refreshQueue: Array<() => Promise<OidcToken>> = [];
  let baseN = 0;
  const api = {
    registerClient: vi.fn(async (region: string): Promise<OidcClient> => ({ clientId: 'cid', clientSecret: 'CLIENT-SECRET', clientSecretExpiresAt: now + 90 * 24 * HOUR, region })),
    startDeviceAuthorization: vi.fn(async () => ({
      deviceCode: 'DEVICE-CODE',
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://device.sso.us-east-1.amazonaws.com/',
      verificationUriComplete: 'https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH',
      expiresAt: now + 600_000,
      intervalMs: 5000
    })),
    createToken: vi.fn(async (_r: string, _c: OidcClient, req: TokenRequest): Promise<OidcToken> => {
      const q = req.grant === 'device' ? tokenQueue : refreshQueue;
      const next = q.shift();
      if (!next) throw new Error(`no ${req.grant} response queued`);
      return next();
    }),
    getRoleCredentials: vi.fn(async (): Promise<AwsCredentials> => {
      baseN++;
      return { accessKeyId: 'AKIABASE', secretAccessKey: 'BASE-SECRET', sessionToken: 'BASE-SESSION', expiration: now + HOUR };
    }),
    callerArn: vi.fn(async () => 'arn:aws:sts::111122223333:assumed-role/AWSReservedSSO_FleetWorkspaceBase_abc/troy@example.com')
  } satisfies AwsSsoApi;
  const timers: Array<{ fn: () => void; at: number; cancelled: boolean }> = [];
  const svc = new AwsSsoService({
    vault,
    api,
    settings: async () => (settings ? structuredClone(settings) : null),
    saveSettings,
    now: clock.now,
    schedule: (fn, ms) => {
      const t = { fn, at: now + ms, cancelled: false };
      timers.push(t);
      return () => (t.cancelled = true);
    }
  });
  const changes: AwsChange[] = [];
  svc.onChange((c) => changes.push(c));
  const grant = (t: Partial<OidcToken> = {}) => tokenQueue.push(async () => ({ accessToken: 'ACCESS-1', expiresAt: now + 8 * HOUR, refreshToken: 'REFRESH-1', ...t }));
  const pend = (kind: AwsSsoError['kind']) => tokenQueue.push(async () => Promise.reject(new AwsSsoError(kind, kind)));
  return { svc, api, vault, clock, changes, timers, grant, pend, tokenQueue, refreshQueue, saveSettings, baseCalls: () => baseN, getSettings: () => settings };
}

/** Starts and completes a sign-in with ACCESS-1. */
async function signIn(t: ReturnType<typeof setup>, token: Partial<OidcToken> = {}) {
  await t.svc.signInStart();
  t.grant(token);
  t.clock.advance(5000);
  const r = await t.svc.signInPoll();
  expect(r.state).toBe('done');
  return r;
}

function expectNoSecrets(v: unknown) {
  const s = JSON.stringify(v) + (v instanceof Error ? v.message : '');
  for (const secret of SECRETS) expect(s).not.toContain(secret);
}

describe('usernameFromArn', () => {
  it('reads the role session name', () => {
    expect(usernameFromArn('arn:aws:sts::111122223333:assumed-role/AWSReservedSSO_Base_abc/troy@example.com')).toBe('troy@example.com');
    expect(usernameFromArn('arn:aws-us-gov:sts::111122223333:assumed-role/R/jane')).toBe('jane');
  });
  it.each(['arn:aws:iam::111122223333:user/troy', 'arn:aws:sts::111122223333:federated-user/troy', 'arn:aws:sts::1:assumed-role/R/x', 'nonsense'])('rejects %s', (arn) => {
    expect(usernameFromArn(arn)).toBeNull();
  });
});

describe('AwsSsoService device flow', () => {
  it('refuses to start until configured', async () => {
    const t = setup({ settings: null });
    await expect(t.svc.signInStart()).rejects.toThrow(/^not-configured:/);
    expect((await t.svc.status()).configured).toBe(false);
  });

  it('registers a client once, caches it, and signs in', async () => {
    const t = setup();
    const start = await t.svc.signInStart();
    expect(start).toEqual({
      userCode: 'ABCD-EFGH',
      verificationUri: 'https://device.sso.us-east-1.amazonaws.com/',
      verificationUriComplete: 'https://device.sso.us-east-1.amazonaws.com/?user_code=ABCD-EFGH',
      expiresAt: expect.any(Number),
      intervalMs: 5000
    });
    expectNoSecrets(start);
    expect(JSON.parse(t.vault.raw(CLIENT_KEY)!)).toMatchObject({ clientId: 'cid', region: 'us-east-1' });

    t.pend('pending');
    t.clock.advance(5000);
    expect(await t.svc.signInPoll()).toEqual({ state: 'pending', intervalMs: 5000 });
    // Polling early doesn't call AWS.
    expect(await t.svc.signInPoll()).toEqual({ state: 'pending', intervalMs: 5000 });
    expect(t.api.createToken).toHaveBeenCalledTimes(1);

    t.grant();
    t.clock.advance(5000);
    const done = await t.svc.signInPoll();
    expectNoSecrets(done);
    expect(done).toEqual({
      state: 'done',
      status: { configured: true, persisted: true, signedIn: true, username: 'troy@example.com', sessionExpiresAt: null, notice: null }
    });
    expect(t.api.createToken.mock.calls[1][2]).toEqual({ grant: 'device', deviceCode: 'DEVICE-CODE' });
    expect(t.changes).toEqual([{ cause: 'sign-in' }]);
    expect(JSON.parse(t.vault.raw(TOKEN_KEY)!)).toMatchObject({ accessToken: 'ACCESS-1', refreshToken: 'REFRESH-1', startUrl: SETTINGS.startUrl });
    expect(JSON.parse(t.vault.raw(PROFILE_KEY)!)).toEqual({ username: 'troy@example.com', expiresAt: null });

    await t.svc.signInStart();
    expect(t.api.registerClient).toHaveBeenCalledTimes(1);
  });

  it('re-registers a client registered in another region', async () => {
    const t = setup();
    await t.svc.signInStart();
    await t.svc.putSettings({ ...SETTINGS, ssoRegion: 'eu-west-1' });
    await t.svc.signInStart();
    expect(t.api.registerClient).toHaveBeenCalledTimes(2);
    expect(t.api.registerClient).toHaveBeenLastCalledWith('eu-west-1');
  });

  it('adds 5 s per slow_down', async () => {
    const t = setup();
    await t.svc.signInStart();
    t.pend('slow-down');
    t.clock.advance(5000);
    expect(await t.svc.signInPoll()).toEqual({ state: 'pending', intervalMs: 10_000 });
    t.clock.advance(5000);
    expect(await t.svc.signInPoll()).toEqual({ state: 'pending', intervalMs: 5000 });
    expect(t.api.createToken).toHaveBeenCalledTimes(1);
  });

  it('ends on an expired device code (AWS or local clock)', async () => {
    const t = setup();
    await t.svc.signInStart();
    t.pend('expired');
    t.clock.advance(5000);
    expect(await t.svc.signInPoll()).toEqual({ state: 'error', message: 'The sign-in code expired. Start again.' });
    expect(await t.svc.signInPoll()).toEqual({ state: 'error', message: 'No sign-in in progress.' });

    await t.svc.signInStart();
    t.clock.advance(601_000);
    expect(await t.svc.signInPoll()).toEqual({ state: 'error', message: 'The sign-in code expired. Start again.' });
  });

  it('reports a denied sign-in', async () => {
    const t = setup();
    await t.svc.signInStart();
    t.pend('denied');
    t.clock.advance(5000);
    expect(await t.svc.signInPoll()).toEqual({ state: 'error', message: 'The sign-in was denied.' });
  });

  it('cancel during the token request drops the result', async () => {
    const t = setup();
    await t.svc.signInStart();
    const d = deferred<OidcToken>();
    t.tokenQueue.push(() => d.promise);
    t.clock.advance(5000);
    const poll = t.svc.signInPoll();
    t.svc.signInCancel();
    d.resolve({ accessToken: 'ACCESS-1', expiresAt: t.clock.now() + HOUR, refreshToken: 'REFRESH-1' });
    expect(await poll).toEqual({ state: 'error', message: 'Sign-in was cancelled.' });
    expect(t.vault.raw(TOKEN_KEY)).toBeNull();
    expect(t.changes).toEqual([]);
  });

  it('sign-out during the base-credential check drops the sign-in', async () => {
    const t = setup();
    await t.svc.signInStart();
    const d = deferred<AwsCredentials>();
    t.api.getRoleCredentials.mockImplementationOnce(() => d.promise);
    t.grant();
    t.clock.advance(5000);
    const poll = t.svc.signInPoll();
    await vi.waitFor(() => expect(t.api.getRoleCredentials).toHaveBeenCalled());
    await t.svc.signOut();
    d.resolve({ accessKeyId: 'AKIABASE', secretAccessKey: 'BASE-SECRET', sessionToken: 'BASE-SESSION', expiration: t.clock.now() + HOUR });
    expect(await poll).toEqual({ state: 'error', message: 'Sign-in was cancelled.' });
    expect(t.vault.raw(TOKEN_KEY)).toBeNull();
  });

  it('sign-out during the token write: no base credentials survive', async () => {
    const t = setup();
    await t.svc.signInStart();
    t.grant();
    t.clock.advance(5000);
    const d = deferred<void>();
    const setSecret = t.vault.setSecret.bind(t.vault);
    let blocked = false;
    t.vault.setSecret = async (scope, key, value) => {
      if (key === TOKEN_KEY && !blocked) {
        blocked = true;
        await d.promise;
      }
      return setSecret(scope, key, value);
    };
    const poll = t.svc.signInPoll();
    await vi.waitFor(() => expect(blocked).toBe(true));
    const out = t.svc.signOut();
    d.resolve();
    await out;
    expect(await poll).toEqual({ state: 'error', message: 'Sign-in was cancelled.' });
    expect(t.vault.raw(TOKEN_KEY)).toBeNull();
    await expect(t.svc.baseSession()).rejects.toBeInstanceOf(AwsSignInNeededError);
    expect(t.changes).not.toContainEqual({ cause: 'sign-in' });
  });

  it('fails without saving when the base permission set is refused', async () => {
    const t = setup();
    await t.svc.signInStart();
    t.api.getRoleCredentials.mockRejectedValueOnce(new AwsSsoError('forbidden', "You don't have access to that account and permission set. (ForbiddenException)", 'ForbiddenException'));
    t.grant();
    t.clock.advance(5000);
    const r = await t.svc.signInPoll();
    expect(r.state).toBe('error');
    expect(r.state === 'error' && r.message).toMatch(/FleetWorkspaceBase in account 111122223333 failed/);
    expectNoSecrets(r);
    expect(t.vault.raw(TOKEN_KEY)).toBeNull();
  });

  it("doesn't echo a non-AWS error", async () => {
    const t = setup();
    t.api.startDeviceAuthorization.mockRejectedValueOnce(new Error('boom CLIENT-SECRET'));
    const err = await t.svc.signInStart().catch((e: unknown) => e);
    expect((err as Error).message).toBe("Couldn't start the AWS sign-in (unexpected error).");
  });

  it('falls back to memory when the vault is unavailable', async () => {
    const t = setup();
    t.vault.available = false;
    await signIn(t);
    expect(t.vault.data.size).toBe(0);
    expect(await t.svc.status()).toMatchObject({ signedIn: true, persisted: false });
  });
});

describe('AwsSsoService base session', () => {
  it('throws AwsSignInNeededError when signed out', async () => {
    const t = setup();
    await expect(t.svc.baseSession()).rejects.toBeInstanceOf(AwsSignInNeededError);
  });

  it('caches base credentials until 5 minutes before expiry', async () => {
    const t = setup();
    await signIn(t);
    expect(t.baseCalls()).toBe(1);
    const s = await t.svc.baseSession();
    expect(s.username).toBe('troy@example.com');
    expect(s.credentials.accessKeyId).toBe('AKIABASE');
    expect(t.baseCalls()).toBe(1);
    t.clock.advance(HOUR - BASE_EARLY_MS - 1);
    await t.svc.baseSession();
    expect(t.baseCalls()).toBe(1);
    t.clock.advance(1);
    await t.svc.baseSession();
    expect(t.baseCalls()).toBe(2);
  });

  it('coalesces concurrent fetches', async () => {
    const t = setup();
    await signIn(t);
    t.clock.advance(HOUR);
    const [a, b] = await Promise.all([t.svc.baseSession(), t.svc.baseSession()]);
    expect(a).toEqual(b);
    expect(t.baseCalls()).toBe(2);
  });

  it('a new base account drops the cache', async () => {
    const t = setup();
    await signIn(t);
    await t.svc.putSettings({ ...SETTINGS, baseAccountId: '999988887777' });
    expect(t.changes.at(-1)).toEqual({ cause: 'sign-in' });
    await t.svc.baseSession();
    expect(t.api.getRoleCredentials).toHaveBeenLastCalledWith('us-east-1', 'ACCESS-1', '999988887777', 'FleetWorkspaceBase');
  });

  it('refreshes the access token first when it is due', async () => {
    const t = setup();
    await signIn(t, { expiresAt: t.clock.now() + HOUR });
    t.clock.advance(HOUR - TOKEN_LEAD_MS);
    t.refreshQueue.push(async () => ({ accessToken: 'ACCESS-2', expiresAt: t.clock.now() + HOUR }));
    await t.svc.baseSession();
    expect(t.api.createToken.mock.calls.at(-1)![2]).toEqual({ grant: 'refresh', refreshToken: 'REFRESH-1' });
    expect(t.api.getRoleCredentials).toHaveBeenLastCalledWith('us-east-1', 'ACCESS-2', SETTINGS.baseAccountId, SETTINGS.basePermissionSet);
    // The refresh token is kept when AWS doesn't rotate it.
    expect(JSON.parse(t.vault.raw(TOKEN_KEY)!)).toMatchObject({ accessToken: 'ACCESS-2', refreshToken: 'REFRESH-1' });
    expect(t.changes).toEqual([{ cause: 'sign-in' }, { cause: 'token-refreshed' }]);
  });

  it('keeps the token through a transient refresh failure before expiry', async () => {
    const t = setup();
    await signIn(t, { expiresAt: t.clock.now() + HOUR });
    t.clock.advance(HOUR - TOKEN_LEAD_MS);
    t.refreshQueue.push(async () => Promise.reject(new AwsSsoError('network', "Couldn't reach AWS.")));
    await t.svc.baseSession();
    expect(JSON.parse(t.vault.raw(TOKEN_KEY)!).accessToken).toBe('ACCESS-1');
  });

  it.each(['invalid-grant', 'expired'] as const)('a %s refresh clears the token, pushes expired, and throws', async (kind) => {
    const t = setup();
    await signIn(t, { expiresAt: t.clock.now() + HOUR });
    t.clock.advance(HOUR);
    t.refreshQueue.push(async () => Promise.reject(new AwsSsoError(kind, kind)));
    const err = await t.svc.baseSession().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AwsSignInNeededError);
    expectNoSecrets(err);
    expect(t.vault.raw(TOKEN_KEY)).toBeNull();
    expect(t.vault.raw(CLIENT_KEY)).not.toBeNull();
    expect(t.changes.at(-1)).toEqual({ cause: 'expired' });
    const st = await t.svc.status();
    expect(st).toMatchObject({ signedIn: false, notice: 'Your AWS sign-in ended. Sign in again.' });
  });

  it('a token without a refresh token expires at its expiry', async () => {
    const t = setup();
    const exp = t.clock.now() + 8 * HOUR;
    await signIn(t, { expiresAt: exp, refreshToken: undefined });
    expect((await t.svc.status()).sessionExpiresAt).toBe(exp);
    t.clock.advance(exp - t.clock.now());
    expect((await t.svc.status()).signedIn).toBe(false);
    await expect(t.svc.baseSession()).rejects.toBeInstanceOf(AwsSignInNeededError);
    expect(t.changes.at(-1)).toEqual({ cause: 'expired' });
  });

  it('an access token AWS refuses is refreshed once, then the session ends', async () => {
    const t = setup();
    await signIn(t);
    t.clock.advance(HOUR);
    t.api.getRoleCredentials.mockRejectedValueOnce(new AwsSsoError('unauthorized', 'refused'));
    t.refreshQueue.push(async () => ({ accessToken: 'ACCESS-2', expiresAt: t.clock.now() + HOUR }));
    await t.svc.baseSession();
    expect(t.api.getRoleCredentials).toHaveBeenLastCalledWith('us-east-1', 'ACCESS-2', expect.any(String), expect.any(String));

    t.clock.advance(HOUR);
    t.api.getRoleCredentials.mockRejectedValueOnce(new AwsSsoError('unauthorized', 'refused'));
    t.refreshQueue.push(async () => Promise.reject(new AwsSsoError('invalid-grant', 'refused')));
    await expect(t.svc.baseSession()).rejects.toBeInstanceOf(AwsSignInNeededError);
    expect(t.vault.raw(TOKEN_KEY)).toBeNull();
  });

  it('sign-out racing a refresh: the refreshed token is not saved', async () => {
    const t = setup();
    await signIn(t, { expiresAt: t.clock.now() + HOUR });
    t.clock.advance(HOUR - TOKEN_LEAD_MS);
    const d = deferred<OidcToken>();
    t.refreshQueue.push(() => d.promise);
    const base = t.svc.baseSession();
    await vi.waitFor(() => expect(t.refreshQueue.length).toBe(0));
    await t.svc.signOut();
    d.resolve({ accessToken: 'ACCESS-2', expiresAt: t.clock.now() + HOUR, refreshToken: 'REFRESH-2' });
    await expect(base).rejects.toBeInstanceOf(AwsSignInNeededError);
    expect(t.vault.raw(TOKEN_KEY)).toBeNull();
    expect(t.changes).toEqual([{ cause: 'sign-in' }, { cause: 'sign-out' }]);
  });

  it('sign-out racing a base fetch: the credentials are not cached', async () => {
    const t = setup();
    await signIn(t);
    t.clock.advance(HOUR);
    const d = deferred<AwsCredentials>();
    t.api.getRoleCredentials.mockImplementationOnce(() => d.promise);
    const base = t.svc.baseSession();
    await vi.waitFor(() => expect(t.api.getRoleCredentials).toHaveBeenCalledTimes(2));
    await t.svc.signOut();
    d.resolve({ accessKeyId: 'AKIABASE', secretAccessKey: 'BASE-SECRET', sessionToken: 'BASE-SESSION', expiration: t.clock.now() + HOUR });
    await expect(base).rejects.toBeInstanceOf(AwsSignInNeededError);
    await expect(t.svc.baseSession()).rejects.toBeInstanceOf(AwsSignInNeededError);
  });

  it('cancelling a new sign-in does not drop a refresh of the current one', async () => {
    const t = setup();
    await signIn(t, { expiresAt: t.clock.now() + HOUR });
    t.clock.advance(HOUR - TOKEN_LEAD_MS);
    const d = deferred<OidcToken>();
    t.refreshQueue.push(() => d.promise);
    const base = t.svc.baseSession();
    await vi.waitFor(() => expect(t.refreshQueue.length).toBe(0));
    await t.svc.signInStart();
    t.svc.signInCancel();
    d.resolve({ accessToken: 'ACCESS-2', expiresAt: t.clock.now() + HOUR });
    await base;
    expect(JSON.parse(t.vault.raw(TOKEN_KEY)!).accessToken).toBe('ACCESS-2');
  });

  it('an unauthorized token joining a timer refresh that failed transiently is not signed out', async () => {
    const t = setup();
    const exp = t.clock.now() + HOUR;
    await signIn(t, { expiresAt: exp });
    const timer = t.timers.filter((x) => !x.cancelled).at(-1)!;
    t.clock.advance(timer.at - t.clock.now() - 1);
    await t.svc.putSettings({ ...SETTINGS, baseAccountId: '999988887777' });
    const creds = deferred<AwsCredentials>();
    t.api.getRoleCredentials.mockImplementationOnce(() => creds.promise);
    const base = t.svc.baseSession();
    await vi.waitFor(() => expect(t.api.getRoleCredentials).toHaveBeenCalledTimes(2));
    t.clock.advance(1);
    const d = deferred<OidcToken>();
    t.refreshQueue.push(() => d.promise);
    timer.fn();
    await vi.waitFor(() => expect(t.refreshQueue.length).toBe(0));
    creds.reject(new AwsSsoError('unauthorized', 'refused'));
    t.refreshQueue.push(async () => ({ accessToken: 'ACCESS-2', expiresAt: t.clock.now() + HOUR }));
    d.reject(new AwsSsoError('network', "Couldn't reach AWS."));
    await base;
    expect(JSON.parse(t.vault.raw(TOKEN_KEY)!).accessToken).toBe('ACCESS-2');
    expect(t.changes).not.toContainEqual({ cause: 'expired' });
  });

  it('a timer refresh that fails transiently retries', async () => {
    const t = setup();
    const exp = t.clock.now() + HOUR;
    await signIn(t, { expiresAt: exp });
    const timer = t.timers.filter((x) => !x.cancelled).at(-1)!;
    t.clock.advance(timer.at - t.clock.now());
    t.refreshQueue.push(async () => Promise.reject(new AwsSsoError('network', "Couldn't reach AWS.")));
    const n = t.timers.length;
    timer.fn();
    await vi.waitFor(() => expect(t.timers.length).toBe(n + 1));
    const retry = t.timers.at(-1)!;
    expect(retry.at).toBe(t.clock.now() + REFRESH_RETRY_MS);
    t.clock.advance(REFRESH_RETRY_MS);
    t.refreshQueue.push(async () => ({ accessToken: 'ACCESS-2', expiresAt: t.clock.now() + HOUR }));
    retry.fn();
    await vi.waitFor(() => expect(JSON.parse(t.vault.raw(TOKEN_KEY)!).accessToken).toBe('ACCESS-2'));
  });

  it('the refresh timer refreshes a due token', async () => {
    const t = setup();
    const exp = t.clock.now() + HOUR;
    await signIn(t, { expiresAt: exp });
    const timer = t.timers.filter((x) => !x.cancelled).at(-1)!;
    expect(timer.at).toBe(exp - TOKEN_LEAD_MS);
    t.clock.advance(timer.at - t.clock.now());
    t.refreshQueue.push(async () => ({ accessToken: 'ACCESS-2', expiresAt: t.clock.now() + HOUR }));
    timer.fn();
    await vi.waitFor(() => expect(JSON.parse(t.vault.raw(TOKEN_KEY)!).accessToken).toBe('ACCESS-2'));
  });
});

describe('AwsSsoService status, settings and sign-out', () => {
  it('status({ refresh }) checks the session with AWS and reports failures without secrets', async () => {
    const t = setup();
    await signIn(t);
    t.clock.advance(HOUR);
    t.api.getRoleCredentials.mockRejectedValueOnce(new AwsSsoError('network', "Couldn't reach AWS. (TimeoutError)", 'TimeoutError'));
    const st = await t.svc.status({ refresh: true });
    expect(st).toMatchObject({ signedIn: true, notice: "Couldn't check your AWS session (Couldn't reach AWS. (TimeoutError))." });
    expectNoSecrets(st);
  });

  it('sign-out purges identity:aws and pushes sign-out', async () => {
    const t = setup();
    await signIn(t);
    await t.svc.signOut();
    expect([...t.vault.data.keys()].filter((k) => k.startsWith(AWS_IDENTITY_SCOPE))).toEqual([]);
    expect(t.changes.at(-1)).toEqual({ cause: 'sign-out' });
    expect(await t.svc.status()).toMatchObject({ signedIn: false, username: null });
    await t.svc.signOut();
    expect(t.changes.filter((c) => c.cause === 'sign-out')).toHaveLength(1);
  });

  it('getSettings round-trips roles; putSettings only writes sign-in fields', async () => {
    const t = setup();
    const v = await t.svc.getSettings();
    expect(v.roles).toEqual(SETTINGS.roles);
    await t.svc.putSettings({ startUrl: ' https://d-123.awsapps.com/start ', ssoRegion: 'us-east-1', baseAccountId: '111122223333', basePermissionSet: 'Other', roles: [] });
    expect(t.saveSettings).toHaveBeenCalledWith({ startUrl: 'https://d-123.awsapps.com/start', ssoRegion: 'us-east-1', baseAccountId: '111122223333', basePermissionSet: 'Other' });
    expect(t.getSettings()!.roles).toEqual(SETTINGS.roles);
  });

  it.each([
    ['http start URL', { startUrl: 'http://d-123.awsapps.com/start' }],
    ['short account', { baseAccountId: '1234' }],
    ['bad region', { ssoRegion: 'US_EAST' }],
    ['bad permission set', { basePermissionSet: 'has space' }],
    ['non-string', { ssoRegion: 1 }]
  ])('putSettings rejects %s without writing', async (_l, patch) => {
    const t = setup();
    await expect(t.svc.putSettings({ ...SETTINGS, ...patch })).rejects.toThrow();
    expect(t.saveSettings).not.toHaveBeenCalled();
  });

  it('a new start URL signs out', async () => {
    const t = setup();
    await signIn(t);
    await t.svc.putSettings({ ...SETTINGS, startUrl: 'https://other.awsapps.com/start' });
    expect(t.vault.raw(TOKEN_KEY)).toBeNull();
    expect(t.changes.at(-1)).toEqual({ cause: 'sign-out' });
    await expect(t.svc.baseSession()).rejects.toBeInstanceOf(AwsSignInNeededError);
  });
});
