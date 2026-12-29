// The expiry drill every credentials provider passes: issue at the provider's
// minimum short lifetime, outlive it, and check what really happens. A provider
// in CREDENTIAL_PROVIDERS without a drill here fails, so a new one (GCP, Azure,
// OCI…) can't ship without saying what its short lifetimes test.
import { describe, expect, it, vi } from 'vitest';
import { CREDENTIAL_PROVIDERS, createCredentialLifetimes, type CredentialProvider } from './credentialLifetime.js';
import { GithubTokenBroker } from './github/tokenBroker.js';
import { createTokenJournal, type JournalVault } from './github/tokenJournal.js';
import { AwsCredBroker } from './aws/credBroker.js';

const WS = 'W1';

function clock() {
  let t = 1_000_000;
  return { now: () => t, tick: (ms: number) => (t += ms) };
}

function memVault(): JournalVault {
  const bags = new Map<string, Map<string, string>>();
  return {
    isVaultAvailable: async () => true,
    isDegraded: async () => false,
    getSecret: async (s, k) => bags.get(s)?.get(k) ?? null,
    setSecret: async (s, k, v) => void (bags.get(s) ?? bags.set(s, new Map()).get(s)!).set(k, v),
    deleteSecret: async (s, k) => void bags.get(s)?.delete(k)
  };
}

const drills: Record<CredentialProvider, () => Promise<void>> = {
  async github() {
    const c = clock();
    const lt = createCredentialLifetimes({ now: c.now, kind: async () => 'container' });
    const caps = CREDENTIAL_PROVIDERS.github;
    await lt.set(WS, { provider: 'github', seconds: caps.minSeconds });
    const revoke = vi.fn(async () => undefined);
    const broker = new GithubTokenBroker({
      journal: createTokenJournal(memVault()),
      readWorkspace: async (id) => ({ id, kind: 'container', githubAccess: { rules: [{ pattern: 'acme/api', public: true, private: true, level: 'write', expiresAt: null }] } }),
      source: async () => ({ ok: true, minter: { login: 'octocat', mint: async () => ({ token: 'ghu_drill', clientId: 'Iv1', expiresAt: c.now() + 3_600_000, revoke }) } }),
      now: c.now,
      shortLifetimeSeconds: (id) => lt.seconds(id, 'github')
    });
    const t = await broker.token(WS, { repo: 'acme/api' });
    expect(Date.parse(t.revokeAt) - c.now()).toBe(caps.minSeconds * 1000);
    c.tick(caps.minSeconds * 1000);
    await broker.sweep();
    // serverExpiry: the token is really revoked at GitHub…
    expect(revoke).toHaveBeenCalledTimes(1);
    // …and a command still using it is told why and how to stop.
    const { message } = await broker.revokeToken(WS, { token: t.token });
    expect(message).toMatch(/set_credential_lifetime/);
    expect(message).toMatch(/clear_credential_lifetime/);
  },

  async aws() {
    const c = clock();
    const lt = createCredentialLifetimes({ now: c.now, kind: async () => 'container' });
    const caps = CREDENTIAL_PROVIDERS.aws;
    await lt.set(WS, { provider: 'aws', seconds: caps.minSeconds });
    const assumeRole = vi.fn(async () => ({ accessKeyId: 'AKIADRILL', secretAccessKey: 's', sessionToken: 't', expiration: c.now() + caps.serverMinSeconds * 1000 }));
    const broker = new AwsCredBroker({
      baseSource: { baseSession: async () => ({ credentials: { accessKeyId: 'ASIA', secretAccessKey: 's', sessionToken: 't', expiration: c.now() + 3_600_000 }, username: 'u' }) },
      assumeRole,
      readWorkspace: async (id) => ({ id, name: 'drill', kind: 'container', awsRoles: ['plan'] }),
      readCatalog: async () => ({ roles: [{ name: 'plan', roleArn: 'arn:aws:iam::111111111111:role/p', region: 'us-east-1', durationSec: 900 }], basePermissionSet: 'B' }),
      now: c.now,
      reportedLifetimeSeconds: (id) => lt.seconds(id, 'aws')
    });
    const first = await broker.credentials(WS, { profile: 'plan' });
    expect(Date.parse(first.Expiration) - c.now()).toBe(caps.minSeconds * 1000);
    c.tick(caps.minSeconds * 1000 + 1000);
    // No serverExpiry: the SDK refreshes on the reported expiry and gets the same, still-valid credentials.
    const again = await broker.credentials(WS, { profile: 'plan' });
    expect(again.AccessKeyId).toBe(first.AccessKeyId);
    expect(Date.parse(again.Expiration)).toBeGreaterThan(Date.parse(first.Expiration));
    expect(assumeRole).toHaveBeenCalledTimes(1);
  }
};

describe('credential expiry drill', () => {
  it.each(Object.keys(CREDENTIAL_PROVIDERS) as CredentialProvider[])('%s passes its drill', async (p) => {
    expect(drills[p], `${p} has no expiry drill`).toBeTypeOf('function');
    await drills[p]();
  });

  it('every drill matches a declared provider', () => {
    expect(Object.keys(drills).sort()).toEqual(Object.keys(CREDENTIAL_PROVIDERS).sort());
  });
});
