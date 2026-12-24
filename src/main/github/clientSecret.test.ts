import { describe, expect, it, vi } from 'vitest';
import { createClientSecretStore } from './clientSecret.js';
import { GITHUB_CLIENT_SECRET_KEY, GITHUB_CLIENT_SECRET_SCOPE, GITHUB_IDENTITY_SCOPE } from '../vaultScopes.js';

const SECRET = '0123456789abcdef0123456789abcdef01234567';

function rig(o: { available?: boolean; clientId?: string | null } = {}) {
  const bag = new Map<string, string>();
  let clientId = o.clientId === undefined ? 'Iv23liAAZlpUnK5QwwCB' : o.clientId;
  const vault = {
    isVaultAvailable: async () => o.available ?? true,
    getSecret: async (s: string, k: string) => bag.get(`${s}/${k}`) ?? null,
    setSecret: async (s: string, k: string, v: string) => void bag.set(`${s}/${k}`, v),
    deleteAllForWorkspace: async (s: string) => {
      for (const k of [...bag.keys()]) if (k.startsWith(`${s}/`)) bag.delete(k);
    }
  };
  const beforeChange = vi.fn(async () => undefined);
  const onChanged = vi.fn();
  const store = createClientSecretStore({ vault, clientId: async () => clientId, beforeChange, onChanged });
  return { store, bag, beforeChange, onChanged, setClientId: (v: string | null) => (clientId = v) };
}

describe('client secret store', () => {
  it('saves to its own host-only scope and status never returns the secret', async () => {
    const r = rig();
    const st = await r.store.set(`  ${SECRET}\n`);
    expect(st).toEqual({ saved: true, forCurrentClientId: true });
    expect(JSON.stringify(st)).not.toContain(SECRET);
    expect(JSON.stringify(await r.store.status())).not.toContain(SECRET);
    expect(JSON.parse(r.bag.get(`${GITHUB_CLIENT_SECRET_SCOPE}/${GITHUB_CLIENT_SECRET_KEY}`)!)).toEqual({ clientId: 'Iv23liAAZlpUnK5QwwCB', secret: SECRET });
    expect([...r.bag.keys()].some((k) => k.startsWith(`${GITHUB_IDENTITY_SCOPE}/`))).toBe(false);
    expect(r.beforeChange).toHaveBeenCalledTimes(1);
    expect(r.onChanged).toHaveBeenCalledTimes(1);
  });

  it('hands the secret out only for the client ID it was saved for', async () => {
    const r = rig();
    await r.store.set(SECRET);
    expect(await r.store.get('Iv23liAAZlpUnK5QwwCB')).toBe(SECRET);
    expect(await r.store.get('Iv23liOTHER')).toBeNull();
    r.setClientId('Iv23liOTHER');
    expect(await r.store.status()).toEqual({ saved: true, forCurrentClientId: false });
  });

  it('rejects malformed input without echoing it', async () => {
    const r = rig();
    for (const bad of ['short', 'has spaces in it 0123456789', 42, null, 'x'.repeat(600)]) {
      const err = await r.store.set(bad).catch((e: Error) => e);
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).not.toContain(String(bad).slice(0, 10) === 'short' ? 'short' : '0123456789');
    }
    expect(r.bag.size).toBe(0);
    expect(r.beforeChange).not.toHaveBeenCalled();
  });

  it('needs a client ID and the vault', async () => {
    await expect(rig({ clientId: null }).store.set(SECRET)).rejects.toThrow(/client ID first/);
    await expect(rig({ available: false }).store.set(SECRET)).rejects.toThrow(/Secret storage/);
  });

  it('clear revokes first, then deletes the scope', async () => {
    const r = rig();
    await r.store.set(SECRET);
    expect(await r.store.clear()).toEqual({ saved: false, forCurrentClientId: false });
    expect(r.bag.size).toBe(0);
    expect(r.beforeChange).toHaveBeenCalledTimes(2);
  });
});
