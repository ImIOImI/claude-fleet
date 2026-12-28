import { describe, expect, it, vi } from 'vitest';
import { createUserSource, READINESS_MESSAGES, type UserSourceDeps, type WorkspaceTokenResult, type WorkspaceTokenState } from './userSource.js';

function rig(o: { clientId?: string | null; secretFor?: string | null; state?: WorkspaceTokenState; token?: WorkspaceTokenResult; vault?: boolean } = {}) {
  const reqs: Array<{ url: string; method: string; body: unknown; auth?: string }> = [];
  const fetch = (async (url: string, init: RequestInit) => {
    if (init.method === 'GET') {
      reqs.push({ url, method: 'GET', body: undefined, auth: (init.headers as Record<string, string>).Authorization });
      return new Response(JSON.stringify({ installations: [{ account: { login: 'acme' }, permissions: { contents: 'write', metadata: 'read' } }] }), { status: 200 });
    }
    reqs.push({ url, method: String(init.method), body: JSON.parse(String(init.body)) });
    return init.method === 'DELETE'
      ? new Response(null, { status: 204 })
      : new Response(JSON.stringify({ token: 'ghu_scoped', expires_at: '2026-12-24T08:00:00Z' }), { status: 201 });
  }) as unknown as typeof globalThis.fetch;
  const clientId = o.clientId === undefined ? 'Iv23liAAZlpUnK5QwwCB' : o.clientId;
  const secretFor = o.secretFor === undefined ? clientId : o.secretFor;
  const byState: WorkspaceTokenResult =
    o.state === 'signed-out' || o.state === 'not-github-app' ? { ok: false, reason: o.state } : { ok: true, token: 'ghu_base', expiresAt: 9, login: 'octocat' };
  const workspaceToken = vi.fn(async (): Promise<WorkspaceTokenResult> => o.token ?? byState);
  const deps: UserSourceDeps = {
    clientId: async () => clientId,
    journalAvailable: async () => o.vault ?? true,
    clientSecret: async (id) => (id === secretFor ? 'secret_0123456789abcdef' : null),
    tokenState: async () => ({ state: o.state ?? 'available', login: o.state === 'signed-out' ? null : 'octocat' }),
    workspaceToken,
    http: { fetch, apiBase: 'https://gh.test' }
  };
  return { src: createUserSource(deps), reqs, workspaceToken };
}

describe('createUserSource readiness', () => {
  it('is ready as the signed-in login', async () => {
    expect(await rig().src.readiness()).toEqual({ ok: true, reason: 'ready', login: 'octocat', message: null });
  });

  it.each([
    ['no client ID', { clientId: null }, 'no-client-id'],
    ['an OAuth App client ID', { clientId: 'Ov23liXYZ' }, 'not-app-client-id'],
    ['a classic OAuth client ID', { clientId: '0123456789abcdef0123' }, 'not-app-client-id'],
    ['no secret storage', { vault: false, secretFor: null }, 'no-vault'],
    ['no secret storage, even with a secret read before', { vault: false }, 'no-vault'],
    ['no client secret', { secretFor: null }, 'no-secret'],
    ['a secret saved for another client ID', { secretFor: 'Iv23liOTHER' }, 'no-secret'],
    ['signed out', { state: 'signed-out' as const }, 'signed-out'],
    ['a non-expiring sign-in', { state: 'not-github-app' as const }, 'not-expiring']
  ])('refuses with %s', async (_name, o, reason) => {
    const r = rig(o);
    const ready = await r.src.readiness();
    expect(ready).toMatchObject({ ok: false, reason, message: READINESS_MESSAGES[reason as keyof typeof READINESS_MESSAGES] });
    const s = await r.src.source();
    expect(s).toEqual({ ok: false, reason, message: READINESS_MESSAGES[reason as keyof typeof READINESS_MESSAGES] });
    expect(r.reqs).toEqual([]);
  });

  it('checks the client ID before secret storage (D226 order)', async () => {
    expect(await rig({ clientId: null, vault: false }).src.readiness()).toMatchObject({ reason: 'no-client-id' });
    expect(await rig({ clientId: 'Ov23liXYZ', vault: false }).src.readiness()).toMatchObject({ reason: 'not-app-client-id' });
    expect(READINESS_MESSAGES['no-vault']).toMatch(/Secret storage isn't available/);
  });

  it('never refreshes from readiness', async () => {
    const r = rig();
    await r.src.readiness();
    expect(r.workspaceToken).not.toHaveBeenCalled();
  });

  it('is unavailable when the sign-in expired and could not be renewed', async () => {
    const s = await rig({ token: { ok: false, reason: 'unavailable' } }).src.source();
    expect(s).toMatchObject({ ok: false, reason: 'unavailable' });
  });
});

describe('createUserSource minter', () => {
  it('scopes the base token and revokes with the same credentials', async () => {
    const r = rig();
    const s = await r.src.source();
    if (!s.ok) throw new Error('not ready');
    expect(s.minter.login).toBe('octocat');
    const t = await s.minter.mint('acme/api', { contents: 'read' });
    expect(t).toMatchObject({ token: 'ghu_scoped', clientId: 'Iv23liAAZlpUnK5QwwCB', expiresAt: Date.parse('2026-12-24T08:00:00Z') });
    await t.revoke();
    expect(r.reqs).toEqual([
      { url: 'https://gh.test/applications/Iv23liAAZlpUnK5QwwCB/token/scoped', method: 'POST', body: { access_token: 'ghu_base', target: 'acme', repositories: ['api'], permissions: { contents: 'read' } } },
      { url: 'https://gh.test/applications/Iv23liAAZlpUnK5QwwCB/token', method: 'DELETE', body: { access_token: 'ghu_scoped' } }
    ]);
  });
});

describe('createUserSource minter installation lookup (#737)', () => {
  it("reads the owner's installation permissions with the base token", async () => {
    const r = rig();
    const s = await r.src.source();
    if (!s.ok) throw new Error('not ready');
    expect(await s.minter.installationPermissions?.('acme')).toEqual({ contents: 'write', metadata: 'read' });
    expect(await s.minter.installationPermissions?.('other')).toBeNull();
    expect(r.reqs[0]).toEqual({ url: 'https://gh.test/user/installations?per_page=100&page=1', method: 'GET', body: undefined, auth: 'Bearer ghu_base' });
  });
});

describe('createUserSource.withBaseToken', () => {
  it('hands the base token and login to the reader only, and returns its result', async () => {
    const r = rig();
    await expect(r.src.withBaseToken(async (t, login) => `${t.length}:${login}`)).resolves.toBe('8:octocat');
  });

  it('throws the readiness message when signed out, without calling the reader', async () => {
    const r = rig({ state: 'signed-out' });
    const fn = vi.fn();
    await expect(r.src.withBaseToken(fn)).rejects.toThrow(READINESS_MESSAGES['signed-out']);
    expect(fn).not.toHaveBeenCalled();
  });
});
