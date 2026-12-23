import { describe, expect, it, vi } from 'vitest';
import { AWS_CHANNELS, registerAwsIpc, type AwsIpcApi } from './awsIpc.js';
import { AwsSsoService, type AwsVault } from './aws/ssoService.js';
import type { AwsSsoApi } from './aws/ssoApi.js';
import type { AwsSettings } from './aws/types.js';

function harness(svc: AwsIpcApi) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  registerAwsIpc({ handle: (ch, fn) => void handlers.set(ch, fn as (...args: unknown[]) => unknown) }, svc);
  const call = (ch: string, ...args: unknown[]) => Promise.resolve().then(() => handlers.get(ch)!({}, ...args));
  return { handlers, call };
}

function mockSvc() {
  return {
    status: vi.fn(async () => ({}) as never),
    signInStart: vi.fn(async () => ({}) as never),
    signInPoll: vi.fn(async () => ({}) as never),
    signInCancel: vi.fn(),
    signOut: vi.fn(async () => undefined),
    getSettings: vi.fn(async () => ({}) as never),
    putSettings: vi.fn(async () => ({}) as never)
  };
}

const FIELDS = { startUrl: 'https://d-1.awsapps.com/start', ssoRegion: 'us-east-1', baseAccountId: '111122223333', basePermissionSet: 'Base' };

describe('aws:* IPC', () => {
  it('registers exactly the aws channels', () => {
    expect([...harness(mockSvc()).handlers.keys()].sort()).toEqual([...AWS_CHANNELS].sort());
  });

  it('passes refresh only when it is literally an own true', async () => {
    const svc = mockSvc();
    const { call } = harness(svc);
    await call('aws:status', { refresh: true });
    await call('aws:status', { refresh: 'yes' });
    await call('aws:status', Object.create({ refresh: true }));
    await call('aws:status');
    expect(svc.status.mock.calls).toEqual([[{ refresh: true }], [{ refresh: false }], [{ refresh: false }], [{ refresh: false }]]);
  });

  it('putSettings forwards only own sign-in fields', async () => {
    const svc = mockSvc();
    const { call } = harness(svc);
    await call('aws:putSettings', { ...FIELDS, roles: [{ name: 'x' }], extra: 1 });
    expect(svc.putSettings.mock.calls).toEqual([[FIELDS]]);
  });

  it.each([null, 'x', [FIELDS], undefined])('putSettings rejects %j', async (arg) => {
    const svc = mockSvc();
    await expect(harness(svc).call('aws:putSettings', arg)).rejects.toThrow('invalid AWS settings');
    expect(svc.putSettings).not.toHaveBeenCalled();
  });

  it('replies from the real service carry no token, secret or credential', async () => {
    let now = 1_000_000;
    const data = new Map<string, string>();
    const vault: AwsVault = {
      isVaultAvailable: async () => true,
      getSecret: async (s, k) => data.get(`${s}/${k}`) ?? null,
      setSecret: async (s, k, v) => void data.set(`${s}/${k}`, v),
      deleteSecret: async (s, k) => void data.delete(`${s}/${k}`),
      deleteAllForWorkspace: async () => data.clear()
    };
    const api: AwsSsoApi = {
      registerClient: async (region) => ({ clientId: 'cid', clientSecret: 'CLIENT-SECRET', clientSecretExpiresAt: now + 1e10, region }),
      startDeviceAuthorization: async () => ({
        deviceCode: 'DEVICE-CODE',
        userCode: 'ABCD-EFGH',
        verificationUri: 'https://device.sso.us-east-1.amazonaws.com/',
        verificationUriComplete: null,
        expiresAt: now + 600_000,
        intervalMs: 1000
      }),
      createToken: async () => ({ accessToken: 'ACCESS-TOKEN', expiresAt: now + 3600_000, refreshToken: 'REFRESH-TOKEN' }),
      getRoleCredentials: async () => ({ accessKeyId: 'AKIA-BASE', secretAccessKey: 'BASE-SECRET', sessionToken: 'BASE-SESSION', expiration: now + 3600_000 }),
      callerArn: async () => 'arn:aws:sts::111122223333:assumed-role/R/troy'
    };
    let settings: AwsSettings = { ...FIELDS, roles: [] };
    const svc = new AwsSsoService({ vault, api, settings: async () => settings, saveSettings: async (s) => void (settings = { ...s, roles: [] }), now: () => now });
    const { call } = harness(svc);
    const replies: unknown[] = [];
    replies.push(await call('aws:signInStart'));
    now += 1000;
    replies.push(await call('aws:signInPoll'));
    replies.push(await call('aws:status', { refresh: true }));
    replies.push(await call('aws:getSettings'));
    replies.push(await call('aws:putSettings', FIELDS));
    replies.push(await call('aws:signOut'));
    const all = JSON.stringify(replies);
    expect(all).toContain('troy');
    for (const s of ['CLIENT-SECRET', 'DEVICE-CODE', 'ACCESS-TOKEN', 'REFRESH-TOKEN', 'AKIA-BASE', 'BASE-SECRET', 'BASE-SESSION']) expect(all).not.toContain(s);
  });
});
