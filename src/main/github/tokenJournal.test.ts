import { describe, expect, it } from 'vitest';
import { createTokenJournal, type JournalEntry, type JournalVault } from './tokenJournal.js';
import { GITHUB_OUTSTANDING_KEY, GITHUB_OUTSTANDING_SCOPE } from '../vaultScopes.js';

function fakeVault(o: { available?: boolean; degraded?: boolean; jitter?: boolean } = {}) {
  const bags = new Map<string, Map<string, string>>();
  const pause = (): Promise<void> => new Promise((r) => setTimeout(r, o.jitter ? Math.floor(Math.random() * 3) : 0));
  const vault: JournalVault = {
    isVaultAvailable: async () => o.available ?? true,
    isDegraded: async () => o.degraded ?? false,
    getSecret: async (s, k) => {
      await pause();
      return bags.get(s)?.get(k) ?? null;
    },
    setSecret: async (s, k, v) => {
      await pause();
      if (!(o.available ?? true)) throw new Error('Vault unavailable');
      if (!bags.has(s)) bags.set(s, new Map());
      bags.get(s)!.set(k, v);
    },
    deleteSecret: async (s, k) => {
      await pause();
      bags.get(s)?.delete(k);
    }
  };
  return { vault, raw: () => bags.get(GITHUB_OUTSTANDING_SCOPE)?.get(GITHUB_OUTSTANDING_KEY) ?? null };
}

const entry = (n: number): JournalEntry => ({
  token: `ghu_tok${n}`,
  clientId: 'Iv23liAAZlpUnK5QwwCB',
  workspaceId: 'WS_A',
  repo: 'acme/api',
  login: 'octocat',
  level: 'write',
  issuedAt: 1000 + n,
  expiresAt: 9000 + n
});

describe('createTokenJournal', () => {
  it('adds, lists and removes entries in the host-only scope', async () => {
    const v = fakeVault();
    const j = createTokenJournal(v.vault);
    await j.add('k1', entry(1));
    await j.add('k2', entry(2));
    expect(await j.list()).toEqual([
      ['k1', entry(1)],
      ['k2', entry(2)]
    ]);
    await j.remove(['k1']);
    expect(await j.list()).toEqual([['k2', entry(2)]]);
    await j.remove(['k2', 'missing']);
    expect(await j.list()).toEqual([]);
    expect(v.raw()).toBeNull();
  });

  it('is available only with a usable, readable vault', async () => {
    expect(await createTokenJournal(fakeVault().vault).available()).toBe(true);
    expect(await createTokenJournal(fakeVault({ available: false }).vault).available()).toBe(false);
    expect(await createTokenJournal(fakeVault({ degraded: true }).vault).available()).toBe(false);
  });

  it('refuses to add without secret storage', async () => {
    await expect(createTokenJournal(fakeVault({ available: false }).vault).add('k1', entry(1))).rejects.toThrow();
    await expect(createTokenJournal(fakeVault({ degraded: true }).vault).add('k1', entry(1))).rejects.toThrow();
  });

  it('keeps every write under concurrent adds and removes', async () => {
    const v = fakeVault({ jitter: true });
    const j = createTokenJournal(v.vault);
    const ops: Promise<void>[] = [];
    for (let n = 0; n < 40; n++) {
      ops.push(j.add(`k${n}`, entry(n)));
      if (n % 3 === 0) ops.push(j.remove([`k${n}`]));
    }
    await Promise.all(ops);
    const keys = (await j.list()).map(([k]) => k).sort();
    const want = Array.from({ length: 40 }, (_, n) => n).filter((n) => n % 3 !== 0).map((n) => `k${n}`).sort();
    expect(keys).toEqual(want);
  });

  it('drops malformed records when reading', async () => {
    const v = fakeVault();
    await v.vault.setSecret(GITHUB_OUTSTANDING_SCOPE, GITHUB_OUTSTANDING_KEY, JSON.stringify({ k1: entry(1), bad: { token: 3 }, worse: null }));
    expect(await createTokenJournal(v.vault).list()).toEqual([['k1', entry(1)]]);
    const ci = { ...entry(2), level: 'write-ci' as const };
    await v.vault.setSecret(GITHUB_OUTSTANDING_SCOPE, GITHUB_OUTSTANDING_KEY, JSON.stringify({ k2: ci, k3: { ...entry(3), level: 'admin' } }));
    expect(await createTokenJournal(v.vault).list()).toEqual([['k2', ci]]);
    await v.vault.setSecret(GITHUB_OUTSTANDING_SCOPE, GITHUB_OUTSTANDING_KEY, 'not json');
    expect(await createTokenJournal(v.vault).list()).toEqual([]);
  });
});
