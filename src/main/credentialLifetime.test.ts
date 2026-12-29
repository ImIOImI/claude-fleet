import { describe, expect, it, vi } from 'vitest';
import { CREDENTIAL_PROVIDERS, createCredentialLifetimes, MAX_OVERRIDE_MINUTES } from './credentialLifetime.js';

function rig() {
  let now = 1_000_000;
  const changed = vi.fn();
  const kinds: Record<string, string> = { C: 'container', L: 'local' };
  const lt = createCredentialLifetimes({ now: () => now, kind: async (id) => kinds[id] ?? null, onChanged: changed });
  return { lt, changed, tick: (ms: number) => (now += ms), now: () => now };
}

describe('credential lifetime overrides', () => {
  it('declares what each provider can really test', () => {
    expect(CREDENTIAL_PROVIDERS.github).toMatchObject({ serverExpiry: true, revoke: true, minSeconds: 10 });
    expect(CREDENTIAL_PROVIDERS.aws).toMatchObject({ serverExpiry: false, revoke: false, serverMinSeconds: 900 });
  });

  it('sets a short lifetime for a window, reports what it tests, and lapses by itself', async () => {
    const r = rig();
    const set = await r.lt.set('C', { provider: 'github', seconds: 30, for_minutes: 20 });
    expect(set).toMatchObject({ provider: 'github', seconds: 30, until: new Date(r.now() + 20 * 60_000).toISOString(), serverExpiry: true });
    expect(set.note).toMatch(/revoked/);
    expect(r.lt.seconds('C', 'github')).toBe(30);
    expect(r.lt.seconds('C', 'aws')).toBeNull();
    expect(r.changed).toHaveBeenCalledWith('C');
    r.tick(20 * 60_000);
    expect(r.lt.seconds('C', 'github')).toBeNull();
    expect(r.lt.list('C')).toEqual([]);
  });

  it('says plainly when only the reported expiry changes', async () => {
    const r = rig();
    const set = await r.lt.set('C', { provider: 'aws', seconds: 30 });
    expect(set.serverExpiry).toBe(false);
    expect(set.note).toMatch(/client-side only/i);
    expect(set.note).toMatch(/15 min/);
    expect(set.until).toBe(new Date(r.now() + 30 * 60_000).toISOString());
  });

  it('clamps to the provider minimum and refuses what it cannot do', async () => {
    const r = rig();
    expect((await r.lt.set('C', { provider: 'github', seconds: 1 })).seconds).toBe(10);
    await expect(r.lt.set('C', { provider: 'gcp', seconds: 30 })).rejects.toThrow(/github, aws/);
    await expect(r.lt.set('C', { provider: 'github', seconds: 'soon' })).rejects.toThrow(/seconds/);
    await expect(r.lt.set('C', { provider: 'github', seconds: 30, for_minutes: MAX_OVERRIDE_MINUTES + 1 })).rejects.toThrow(/for_minutes/);
    await expect(r.lt.set('L', { provider: 'github', seconds: 30 })).rejects.toThrow(/container workspaces/);
    await expect(r.lt.set('GONE', { provider: 'github', seconds: 30 })).rejects.toThrow(/container workspaces/);
  });

  it('only ever lowers: it never lengthens a lifetime', async () => {
    const r = rig();
    await expect(r.lt.set('C', { provider: 'github', seconds: CREDENTIAL_PROVIDERS.github.maxSeconds + 1 })).rejects.toThrow(/at most/);
  });

  it('clears one provider or all, and lists what is active', async () => {
    const r = rig();
    await r.lt.set('C', { provider: 'github', seconds: 30 });
    await r.lt.set('C', { provider: 'aws', seconds: 60 });
    expect(r.lt.list('C').map((o) => o.provider).sort()).toEqual(['aws', 'github']);
    expect(r.lt.clear('C', 'github')).toEqual({ cleared: ['github'] });
    expect(r.lt.list('C').map((o) => o.provider)).toEqual(['aws']);
    expect(r.lt.clear('C')).toEqual({ cleared: ['aws'] });
    expect(r.lt.clear('C')).toEqual({ cleared: [] });
    expect(() => r.lt.clear('C', 'gcp')).toThrow(/github, aws/);
  });
});
