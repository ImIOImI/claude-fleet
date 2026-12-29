import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AwsCredBroker,
  AwsCredError,
  CACHE_MARGIN_MS,
  MSG_NOT_CONTAINER,
  MSG_SIGN_IN,
  cleanStsName,
  msgDenied,
  msgNotAssigned,
  roleSessionName,
  type AssumeRoleInput,
  type BrokerLogEntry,
  type BrokerWorkspace,
  type CredBrokerDeps
} from './credBroker.js';
import { AwsSignInNeededError, type AwsRoleEntry } from './types.js';

const SECRET = 'SECRETsecretSECRET';
const TOKEN = 'TOKENtokenTOKEN';
const BASE_SECRET = 'BASEsecretBASE';
const T0 = Date.UTC(2026, 11, 23, 12, 0, 0);

function awsError(name: string): Error {
  const e = new Error(`${name} happened`);
  e.name = name;
  return e;
}

interface Harness {
  broker: AwsCredBroker;
  deps: CredBrokerDeps;
  calls: AssumeRoleInput[];
  logs: BrokerLogEntry[];
  ws: BrokerWorkspace;
  roles: AwsRoleEntry[];
  clock: { t: number };
  assume: ReturnType<typeof vi.fn>;
  base: ReturnType<typeof vi.fn>;
  denied: ReturnType<typeof vi.fn>;
  signIn: ReturnType<typeof vi.fn>;
  sleeps: number[];
}

function harness(): Harness {
  const clock = { t: T0 };
  const calls: AssumeRoleInput[] = [];
  const logs: BrokerLogEntry[] = [];
  const sleeps: number[] = [];
  const ws: BrokerWorkspace = { id: 'W1', name: 'infra plan/dev', kind: 'container', awsRoles: ['plan', 'ro'] };
  const roles: AwsRoleEntry[] = [
    { name: 'plan', roleArn: 'arn:aws:iam::111111111111:role/fleet-ws-plan', region: 'us-east-1', durationSec: 1800 },
    { name: 'ro', roleArn: 'arn:aws:iam::222222222222:role/fleet-ws-ro', region: 'eu-west-1', durationSec: 3600 }
  ];
  let n = 0;
  const assume = vi.fn(async (input: AssumeRoleInput) => {
    calls.push(input);
    n++;
    return { accessKeyId: `AKIA${n}`, secretAccessKey: SECRET, sessionToken: TOKEN, expiration: clock.t + input.durationSeconds * 1000 };
  });
  const base = vi.fn(async () => ({
    credentials: { accessKeyId: 'ASIABASE', secretAccessKey: BASE_SECRET, sessionToken: 'BASETOKEN', expiration: clock.t + 3600_000 },
    username: 'troy.knapp@example.com'
  }));
  const denied = vi.fn();
  const signIn = vi.fn();
  const deps: CredBrokerDeps = {
    baseSource: { baseSession: base },
    assumeRole: assume,
    readWorkspace: async (id) => (id === ws.id ? { ...ws, awsRoles: ws.awsRoles ? [...ws.awsRoles] : undefined } : null),
    readCatalog: async () => ({ roles: roles.map((r) => ({ ...r })), basePermissionSet: 'FleetWorkspaceBase' }),
    log: (e) => logs.push(e),
    onDenied: denied,
    onSignInNeeded: signIn,
    now: () => clock.t,
    sleep: async (ms) => {
      sleeps.push(ms);
    }
  };
  return { broker: new AwsCredBroker(deps), deps, calls, logs, ws, roles, clock, assume, base, denied, signIn, sleeps };
}

let h: Harness;
beforeEach(() => {
  h = harness();
});

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AwsCredError);
    return (e as Error).message;
  }
  throw new Error('expected a refusal');
}

describe('names', () => {
  it('cleans the session name to the STS charset and 64 chars', () => {
    expect(roleSessionName('infra plan/dev')).toBe('fleet-infra-plan-dev');
    expect(roleSessionName('x'.repeat(100))).toHaveLength(64);
    expect(cleanStsName('a+b=c,d.e@f-g_h')).toBe('a+b=c,d.e@f-g_h');
  });
});

describe('a successful request', () => {
  it('assumes the role with the base session and returns credential_process JSON', async () => {
    const out = await h.broker.credentials('W1', { profile: 'plan' });
    expect(h.calls).toEqual([
      {
        roleArn: 'arn:aws:iam::111111111111:role/fleet-ws-plan',
        roleSessionName: 'fleet-infra-plan-dev',
        sourceIdentity: 'troy.knapp@example.com',
        durationSeconds: 1800,
        region: 'us-east-1',
        credentials: expect.objectContaining({ accessKeyId: 'ASIABASE' })
      }
    ]);
    expect(out).toEqual({
      Version: 1,
      AccessKeyId: 'AKIA1',
      SecretAccessKey: SECRET,
      SessionToken: TOKEN,
      Expiration: new Date(T0 + 1800_000).toISOString()
    });
    expect(h.broker.profileUsage('W1', 'plan')).toEqual({ lastUsedAt: T0, credsExpireAt: T0 + 1800_000 });
    expect(h.broker.profileUsage('W1', 'ro')).toEqual({ lastUsedAt: null, credsExpireAt: null });
  });

  it('serves the cache until 5 minutes before expiry', async () => {
    await h.broker.credentials('W1', { profile: 'plan' });
    h.clock.t = T0 + 1800_000 - CACHE_MARGIN_MS - 1;
    expect((await h.broker.credentials('W1', { profile: 'plan' })).AccessKeyId).toBe('AKIA1');
    h.clock.t = T0 + 1800_000 - CACHE_MARGIN_MS;
    expect((await h.broker.credentials('W1', { profile: 'plan' })).AccessKeyId).toBe('AKIA2');
    expect(h.logs.map((l) => l.outcome)).toEqual(['issued', 'cached', 'issued']);
  });

  it('coalesces concurrent misses for one key', async () => {
    const outs = await Promise.all([1, 2, 3].map(() => h.broker.credentials('W1', { profile: 'plan' })));
    expect(h.assume).toHaveBeenCalledTimes(1);
    expect(h.logs.filter((l) => l.outcome === 'issued')).toHaveLength(1);
    expect(new Set(outs.map((o) => o.AccessKeyId))).toEqual(new Set(['AKIA1']));
  });

  it('uses a new cache key when the catalog ARN changes', async () => {
    await h.broker.credentials('W1', { profile: 'plan' });
    h.roles[0].roleArn = 'arn:aws:iam::111111111111:role/fleet-ws-plan2';
    const out = await h.broker.credentials('W1', { profile: 'plan' });
    expect(out.AccessKeyId).toBe('AKIA2');
    expect(h.calls[1].roleArn).toBe('arn:aws:iam::111111111111:role/fleet-ws-plan2');
  });

  it('checks the base session even on a cache hit', async () => {
    await h.broker.credentials('W1', { profile: 'plan' });
    h.base.mockRejectedValueOnce(new AwsSignInNeededError());
    expect(await refusal(h.broker.credentials('W1', { profile: 'plan' }))).toBe(MSG_SIGN_IN);
  });
});

describe('refusals', () => {
  it('refuses a non-container workspace', async () => {
    h.ws.kind = 'local';
    expect(await refusal(h.broker.credentials('W1', { profile: 'plan' }))).toBe(MSG_NOT_CONTAINER);
    expect(await refusal(h.broker.credentials('nope', { profile: 'plan' }))).toBe(MSG_NOT_CONTAINER);
    expect(h.assume).not.toHaveBeenCalled();
  });

  it('refuses an unassigned profile', async () => {
    h.ws.awsRoles = ['ro'];
    expect(await refusal(h.broker.credentials('W1', { profile: 'plan' }))).toBe(msgNotAssigned('plan'));
    expect(msgNotAssigned('plan')).toBe(
      'claude-fleet: role "plan" isn\'t assigned to this workspace. Add it under Edit workspace → AWS roles.'
    );
  });

  it('refuses a malformed profile without echoing it unbounded', async () => {
    expect(await refusal(h.broker.credentials('W1', { profile: 'a b\nc' }))).toBe(msgNotAssigned('a?b?c'));
    expect(await refusal(h.broker.credentials('W1', { profile: 'x'.repeat(500) }))).toBe(msgNotAssigned('x'.repeat(64)));
    expect(await refusal(h.broker.credentials('W1', {}))).toBe(msgNotAssigned(''));
    expect(h.logs.every((l) => l.profile.length <= 64 && !l.profile.includes('\n'))).toBe(true);
  });

  it('shows a base-session AwsSsoError by its safe message', async () => {
    const e = new Error("Couldn't reach AWS. (TimeoutError)");
    e.name = 'AwsSsoError';
    h.base.mockRejectedValueOnce(e);
    expect(await refusal(h.broker.credentials('W1', { profile: 'plan' }))).toBe("claude-fleet: AWS sign-in error: Couldn't reach AWS. (TimeoutError)");
  });

  it('refuses a role removed from the workspace while its credentials are cached', async () => {
    await h.broker.credentials('W1', { profile: 'plan' });
    h.ws.awsRoles = ['ro'];
    expect(await refusal(h.broker.credentials('W1', { profile: 'plan' }))).toBe(msgNotAssigned('plan'));
  });

  it('refuses a role missing from the catalog', async () => {
    h.roles.splice(0, 1);
    expect(await refusal(h.broker.credentials('W1', { profile: 'plan' }))).toBe(msgNotAssigned('plan'));
  });

  it('maps a signed-out base session to the sign-in message', async () => {
    h.base.mockRejectedValueOnce(new AwsSignInNeededError());
    expect(await refusal(h.broker.credentials('W1', { profile: 'plan' }))).toBe(
      'claude-fleet: AWS sign-in needed. Sign in from Settings → Account → AWS, then retry.'
    );
    expect(h.signIn).toHaveBeenCalledTimes(1);
    expect(h.logs.at(-1)?.outcome).toBe('sign-in-needed');
  });

  it('maps AccessDenied to the trust message with an errors row, no retries', async () => {
    h.assume.mockRejectedValueOnce(awsError('AccessDenied'));
    expect(await refusal(h.broker.credentials('W1', { profile: 'plan' }))).toBe(
      'claude-fleet: AWS refused role "plan": AccessDenied. Check that the role trusts the FleetWorkspaceBase permission set.'
    );
    expect(msgDenied('plan', 'AccessDenied', 'X')).toContain('the X permission set');
    expect(h.denied).toHaveBeenCalledWith({ workspaceId: 'W1', profile: 'plan', code: 'AccessDenied' });
    expect(h.assume).toHaveBeenCalledTimes(1);
    expect(h.logs.map((l) => l.outcome)).toEqual(['denied']);
  });
});

describe('retries', () => {
  it('retries throttling three times with backoff, then succeeds', async () => {
    h.assume
      .mockRejectedValueOnce(awsError('Throttling'))
      .mockRejectedValueOnce(awsError('ECONNRESET'))
      .mockRejectedValueOnce(awsError('TimeoutError'));
    const out = await h.broker.credentials('W1', { profile: 'plan' });
    expect(out.AccessKeyId).toBe('AKIA1');
    expect(h.sleeps).toEqual([250, 500, 1000]);
  });

  it('surfaces the AWS error after the third retry', async () => {
    for (let i = 0; i < 4; i++) h.assume.mockRejectedValueOnce(awsError('Throttling'));
    expect(await refusal(h.broker.credentials('W1', { profile: 'plan' }))).toBe(
      'claude-fleet: AWS error for role "plan": Throttling.'
    );
    expect(h.assume).toHaveBeenCalledTimes(4);
    expect(h.logs.at(-1)).toEqual({ workspaceId: 'W1', profile: 'plan', outcome: 'error', code: 'Throttling' });
  });

  it('does not retry other errors', async () => {
    h.assume.mockRejectedValueOnce(awsError('ValidationError'));
    expect(await refusal(h.broker.credentials('W1', { profile: 'plan' }))).toMatch(/ValidationError/);
    expect(h.assume).toHaveBeenCalledTimes(1);
  });
});

it('never puts credentials in logs or refusal messages', async () => {
  await h.broker.credentials('W1', { profile: 'plan' });
  h.assume.mockRejectedValueOnce(awsError('AccessDenied'));
  h.clock.t += 3600_000;
  await refusal(h.broker.credentials('W1', { profile: 'plan' }));
  const logged = JSON.stringify(h.logs) + JSON.stringify(h.denied.mock.calls);
  for (const s of [SECRET, TOKEN, BASE_SECRET, 'AKIA1', 'ASIABASE']) expect(logged).not.toContain(s);
});

it('forget drops one workspace or all cached credentials', async () => {
  await h.broker.credentials('W1', { profile: 'plan' });
  h.broker.forget('W2');
  expect((await h.broker.credentials('W1', { profile: 'plan' })).AccessKeyId).toBe('AKIA1');
  h.broker.forget('W1');
  expect(h.broker.profileUsage('W1', 'plan').lastUsedAt).toBeNull();
  expect((await h.broker.credentials('W1', { profile: 'plan' })).AccessKeyId).toBe('AKIA2');
  h.broker.forget();
  expect((await h.broker.credentials('W1', { profile: 'plan' })).AccessKeyId).toBe('AKIA3');
});

it('reports only the AWS error name, never its message text', async () => {
  const e = new Error(`signature for ${BASE_SECRET} mismatched`);
  e.name = 'SignatureDoesNotMatch';
  h.assume.mockRejectedValueOnce(e);
  const msg = await refusal(h.broker.credentials('W1', { profile: 'plan' }));
  expect(msg).toBe('claude-fleet: AWS error for role "plan": SignatureDoesNotMatch.');
  expect(JSON.stringify(h.logs)).not.toContain(BASE_SECRET);
});

it('an AssumeRole in flight across forget() does not refill the cache', async () => {
  let release!: () => void;
  h.assume.mockImplementationOnce(async (input: AssumeRoleInput) => {
    await new Promise<void>((r) => (release = r));
    return { accessKeyId: 'AKIASTALE', secretAccessKey: SECRET, sessionToken: TOKEN, expiration: h.clock.t + input.durationSeconds * 1000 };
  });
  const first = h.broker.credentials('W1', { profile: 'plan' });
  await vi.waitFor(() => expect(h.assume).toHaveBeenCalledTimes(1));
  h.broker.forget();
  const second = h.broker.credentials('W1', { profile: 'plan' });
  release();
  expect((await first).AccessKeyId).toBe('AKIASTALE');
  expect((await second).AccessKeyId).not.toBe('AKIASTALE');
  expect((await h.broker.credentials('W1', { profile: 'plan' })).AccessKeyId).not.toBe('AKIASTALE');
});

describe('short reported lifetime (set_credential_lifetime)', () => {
  it('reports the earlier expiry so the SDK refreshes, and hands back the same credentials when it does', async () => {
    const b = new AwsCredBroker({ ...h.deps, reportedLifetimeSeconds: (id) => (id === 'W1' ? 30 : null) });
    const first = await b.credentials('W1', { profile: 'plan' });
    expect(first.Expiration).toBe(new Date(T0 + 30_000).toISOString());
    h.clock.t += 31_000;
    const again = await b.credentials('W1', { profile: 'plan' });
    expect(again.AccessKeyId).toBe(first.AccessKeyId);
    expect(again.Expiration).toBe(new Date(T0 + 61_000).toISOString());
    expect(h.calls).toHaveLength(1);
    expect(h.logs.at(-1)).toMatchObject({ outcome: 'cached', expiresAt: T0 + 1800_000, reportedSeconds: 30 });
  });

  it('never reports later than the real expiry', async () => {
    const b = new AwsCredBroker({ ...h.deps, reportedLifetimeSeconds: () => 7200 });
    expect((await b.credentials('W1', { profile: 'plan' })).Expiration).toBe(new Date(T0 + 1800_000).toISOString());
  });
});
