import { describe, expect, it, vi } from 'vitest';
import { GithubScopeError } from './userTokens.js';
import { READINESS_MESSAGES, type UserSourceResult } from './userSource.js';
import {
  GithubTokenBroker,
  levelPermissions,
  MSG_ACCESS_CHANGED,
  MSG_NOT_CONTAINER,
  msgNoAccess,
  msgNotInList,
  msgNotReady,
  msgRefused,
  msgUnauthorized,
  SWEEP_AFTER_MS,
  type TokenBrokerLogEntry,
  type TokenBrokerWorkspace
} from './tokenBroker.js';
import type { GithubAccess } from '../../preload/githubTokenTypes.js';

const A = 'WS_A';
const B = 'WS_B';
const HOUR = 3_600_000;

type NotReady = Extract<UserSourceResult, { ok: false }>;

function rig(o: { access?: Record<string, GithubAccess | undefined>; kinds?: Record<string, string>; notReady?: NotReady } = {}) {
  let now = 1_000_000;
  let n = 0;
  const access: Record<string, GithubAccess | undefined> = o.access ?? { [A]: { repositories: ['acme/api', 'acme/web'], level: 'write' }, [B]: { repositories: ['acme/api'], level: 'read' } };
  const kinds: Record<string, string> = o.kinds ?? {};
  let notReady: NotReady | null = o.notReady ?? null;
  let login = 'octocat';
  const revoke = vi.fn(async (_t: string) => undefined);
  const minted = (token: string, expiresAt: number) => ({ token, expiresAt, revoke: () => revoke(token) });
  const mint = vi.fn(async (_repo: string, _p: unknown) => minted(`ghu_tok${++n}`, now + HOUR));
  const logs: TokenBrokerLogEntry[] = [];
  const changed = vi.fn();
  const broker = new GithubTokenBroker({
    readWorkspace: async (id): Promise<TokenBrokerWorkspace | null> =>
      id === 'GONE' ? null : { id, kind: kinds[id] ?? 'container', githubAccess: access[id] },
    source: async () => (notReady ?? { ok: true, minter: { login, mint } }),
    now: () => now,
    log: (e) => logs.push(e),
    onTokensChanged: changed
  });
  return {
    broker, mint, revoke, logs, changed, access, minted,
    tick: (ms: number) => (now += ms),
    setNotReady: (v: NotReady | null) => (notReady = v),
    setLogin: (v: string) => (login = v)
  };
}

describe('levelPermissions (D211)', () => {
  it('maps each level to its ceiling', () => {
    expect(levelPermissions('read')).toEqual({ contents: 'read', metadata: 'read', pull_requests: 'read', issues: 'read' });
    expect(levelPermissions('write')).toEqual({ contents: 'write', metadata: 'read', pull_requests: 'read', issues: 'read' });
    expect(levelPermissions('write-prs')).toEqual({
      contents: 'write', metadata: 'read', pull_requests: 'write', issues: 'write', checks: 'read', actions: 'read', statuses: 'read'
    });
  });
});

describe('GithubTokenBroker.token', () => {
  it('mints one repo at the workspace level and counts it', async () => {
    const r = rig();
    const reply = await r.broker.token(A, { repo: 'Acme/API.git' });
    expect(reply).toEqual({ token: 'ghu_tok1', expiresAt: new Date(1_000_000 + HOUR).toISOString() });
    expect(r.mint).toHaveBeenCalledWith('acme/api', levelPermissions('write'));
    await r.broker.token(B, { repo: 'acme/api' });
    expect(r.mint).toHaveBeenLastCalledWith('acme/api', levelPermissions('read'));
    expect(r.broker.usage(A)).toEqual({ issuedLastHour: 1, lastUsedAt: 1_000_000, outstanding: 1 });
    expect(r.logs.filter((l) => l.outcome === 'issued')).toHaveLength(2);
    expect(r.changed).toHaveBeenCalledWith(A);
  });

  it('refuses a repo outside the list at call time, and wildcards', async () => {
    const r = rig();
    await expect(r.broker.token(A, { repo: 'acme/secret' })).rejects.toThrow(msgNotInList('acme/secret'));
    await expect(r.broker.token(A, { repo: 'acme/*' })).rejects.toThrow(/isn't in this workspace's GitHub access/);
    await expect(r.broker.token(A, {})).rejects.toThrow(/isn't in this workspace's GitHub access/);
    r.access[A] = { repositories: ['acme/web'], level: 'write' };
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgNotInList('acme/api'));
    r.access[A] = undefined;
    await expect(r.broker.token(A, { repo: 'acme/web' })).rejects.toThrow(msgNotInList('acme/web'));
    expect(r.mint).not.toHaveBeenCalled();
    expect(r.logs.every((l) => l.outcome === 'refused')).toBe(true);
  });

  it('refuses local, remote and unknown callers', async () => {
    const r = rig({ kinds: { L: 'local', R: 'remote' }, access: { L: { repositories: ['acme/api'], level: 'write' }, R: { repositories: ['acme/api'], level: 'write' } } });
    for (const id of ['L', 'R', 'GONE']) await expect(r.broker.token(id, { repo: 'acme/api' })).rejects.toThrow(MSG_NOT_CONTAINER);
    expect(r.mint).not.toHaveBeenCalled();
  });

  it('refuses with the readiness message when no user token can be scoped', async () => {
    for (const reason of ['no-client-id', 'not-app-client-id', 'no-secret', 'signed-out', 'not-expiring', 'unavailable'] as const) {
      const r = rig({ notReady: { ok: false, reason, message: READINESS_MESSAGES[reason] } });
      await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgNotReady(READINESS_MESSAGES[reason]));
      expect(r.mint).not.toHaveBeenCalled();
      expect(r.logs).toEqual([{ workspaceId: A, repo: 'acme/api', outcome: 'refused', code: reason }]);
    }
    expect(msgNotReady(READINESS_MESSAGES['signed-out'])).toBe('claude-fleet: Sign in with GitHub in Settings → Account.');
  });

  it('maps GitHub failures to user-facing lines', async () => {
    const r = rig();
    for (const status of [403, 404, 422]) {
      r.mint.mockRejectedValueOnce(new GithubScopeError(status, 'the token scope request'));
      await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgNoAccess('acme/api', 'octocat'));
    }
    expect(msgNoAccess('acme/api', 'octocat')).toBe("claude-fleet: the GitHub App isn't installed on acme, or octocat doesn't have access to acme/api.");
    r.mint.mockRejectedValueOnce(new GithubScopeError(401, 'the token scope request'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgUnauthorized('acme/api'));
    r.mint.mockRejectedValueOnce(new GithubScopeError(500, 'the token scope request'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow('claude-fleet: GitHub error for acme/api: GitHub answered 500 to the token scope request.');
    r.mint.mockRejectedValueOnce(new Error('boom ghu_leak'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow('claude-fleet: GitHub error for acme/api: unexpected error.');
    expect(r.logs.map((l) => [l.outcome, l.code])).toEqual([
      ['refused', '403'], ['refused', '404'], ['refused', '422'], ['refused', '401'], ['error', '500'], ['error', 'Error']
    ]);
    expect(msgRefused('x', 403)).toContain('403');
  });

  it('audits issue and revoke with workspace, repo, level, login and times, never the token', async () => {
    const r = rig();
    const { token } = await r.broker.token(A, { repo: 'acme/api' });
    r.tick(5000);
    await r.broker.revokeToken(A, { token });
    expect(r.logs).toEqual([
      { workspaceId: A, repo: 'acme/api', outcome: 'issued', login: 'octocat', level: 'write', issuedAt: 1_000_000, expiresAt: 1_000_000 + HOUR },
      { workspaceId: A, repo: 'acme/api', outcome: 'revoked', login: 'octocat', level: 'write', issuedAt: 1_000_000, expiresAt: 1_000_000 + HOUR, revokedAt: 1_005_000, cause: 'op-end' }
    ]);
    expect(JSON.stringify(r.logs)).not.toContain(token);
  });

  it('revokes and refuses a token minted while the access changed', async () => {
    const r = rig();
    let release!: () => void;
    r.mint.mockImplementationOnce(async () => {
      await new Promise<void>((res) => (release = res));
      return r.minted('ghu_race', 1_000_000 + HOUR);
    });
    const p = r.broker.token(A, { repo: 'acme/api' });
    await vi.waitFor(() => expect(release).toBeDefined());
    const prev = r.access[A];
    r.access[A] = { repositories: ['acme/web'], level: 'write' };
    await r.broker.accessChanged(A, r.access[A], prev);
    release();
    await expect(p).rejects.toThrow(MSG_ACCESS_CHANGED);
    expect(r.revoke).toHaveBeenCalledWith('ghu_race');
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoked', cause: 'access-changed-mid-mint' });
    expect(r.broker.usage(A).outstanding).toBe(0);
  });

  it('never puts a token in a log entry or an error', async () => {
    const r = rig();
    const { token } = await r.broker.token(A, { repo: 'acme/api' });
    await r.broker.revokeToken(A, { token });
    await r.broker.token(A, { repo: `acme/${token}` }).catch(() => undefined);
    expect(JSON.stringify(r.logs)).not.toContain('ghu_tok1');
  });
});

describe('GithubTokenBroker revocation', () => {
  it('revokes only a token this workspace was issued and still holds', async () => {
    const r = rig();
    const a = await r.broker.token(A, { repo: 'acme/api' });
    expect(await r.broker.revokeToken(B, { token: a.token })).toEqual({ revoked: false });
    expect(r.revoke).not.toHaveBeenCalled();
    expect(await r.broker.revokeToken(A, { token: a.token })).toEqual({ revoked: true });
    expect(r.revoke).toHaveBeenCalledWith(a.token);
    expect(await r.broker.revokeToken(A, { token: a.token })).toEqual({ revoked: false });
    expect(await r.broker.revokeToken(A, { token: 'ghs_never' })).toEqual({ revoked: false });
    expect(await r.broker.revokeToken(A, { token: 42 })).toEqual({ revoked: false });
    expect(r.revoke).toHaveBeenCalledTimes(1);
  });

  it('sweeps what has been outstanding for 15 minutes', async () => {
    const r = rig();
    const old = await r.broker.token(A, { repo: 'acme/api' });
    r.tick(SWEEP_AFTER_MS - 1000);
    const fresh = await r.broker.token(A, { repo: 'acme/web' });
    r.tick(1000);
    await r.broker.sweep();
    expect(r.revoke.mock.calls.map((c) => c[0])).toEqual([old.token]);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'swept', repo: 'acme/api' });
    expect(r.broker.usage(A).outstanding).toBe(1);
    r.tick(SWEEP_AFTER_MS);
    await r.broker.sweep();
    expect(r.revoke.mock.calls.map((c) => c[0])).toEqual([old.token, fresh.token]);
  });

  it('drops expired tokens without calling GitHub', async () => {
    const r = rig();
    r.mint.mockResolvedValueOnce(r.minted('ghu_short', 1_000_000 + 1000));
    await r.broker.token(A, { repo: 'acme/api' });
    r.tick(2000);
    await r.broker.sweep();
    expect(r.revoke).not.toHaveBeenCalled();
    expect(r.broker.usage(A).outstanding).toBe(0);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'expired', repo: 'acme/api', login: 'octocat' });
  });

  it('access change revokes tokens for dropped repos; a level change or removal revokes all', async () => {
    const r = rig();
    const api = await r.broker.token(A, { repo: 'acme/api' });
    const web = await r.broker.token(A, { repo: 'acme/web' });
    const other = await r.broker.token(B, { repo: 'acme/api' });
    await r.broker.accessChanged(A, { repositories: ['acme/web'], level: 'write' }, { repositories: ['acme/api', 'acme/web'], level: 'write' });
    expect(r.revoke.mock.calls.map((c) => c[0])).toEqual([api.token]);
    await r.broker.accessChanged(A, { repositories: ['acme/web'], level: 'read' }, { repositories: ['acme/web'], level: 'write' });
    expect(r.revoke.mock.calls.map((c) => c[0])).toEqual([api.token, web.token]);
    expect(r.broker.usage(B).outstanding).toBe(1);
    await r.broker.accessChanged(B, undefined, { repositories: ['acme/api'], level: 'read' });
    expect(r.revoke.mock.calls.map((c) => c[0])).toContain(other.token);
  });

  it('removing a workspace revokes its tokens and forgets its counts', async () => {
    const r = rig();
    const a = await r.broker.token(A, { repo: 'acme/api' });
    await r.broker.token(B, { repo: 'acme/api' });
    await r.broker.forgetWorkspace(A);
    expect(r.revoke.mock.calls.map((c) => c[0])).toEqual([a.token]);
    expect(r.broker.usage(A)).toEqual({ issuedLastHour: 0, lastUsedAt: null, outstanding: 0 });
    expect(r.broker.usage(B).outstanding).toBe(1);
  });

  it('sign-out revokes everything, with the cause in the audit', async () => {
    const r = rig();
    await r.broker.token(A, { repo: 'acme/api' });
    await r.broker.token(B, { repo: 'acme/api' });
    await r.broker.revokeAll('sign-out');
    expect(r.revoke).toHaveBeenCalledTimes(2);
    expect(r.broker.usage(A).outstanding + r.broker.usage(B).outstanding).toBe(0);
    expect(r.logs.filter((l) => l.outcome === 'revoked').map((l) => l.cause)).toEqual(['sign-out', 'sign-out']);
  });

  it('revokes a token minted while the user signed out, and refuses it', async () => {
    const r = rig();
    let release!: () => void;
    r.mint.mockImplementationOnce(async () => {
      await new Promise<void>((res) => (release = res));
      return r.minted('ghu_race', 1_000_000 + HOUR);
    });
    const p = r.broker.token(A, { repo: 'acme/api' });
    await vi.waitFor(() => expect(release).toBeDefined());
    r.setNotReady({ ok: false, reason: 'signed-out', message: READINESS_MESSAGES['signed-out'] });
    await r.broker.revokeAll('sign-out');
    release();
    await expect(p).rejects.toThrow(MSG_ACCESS_CHANGED);
    expect(r.revoke).toHaveBeenCalledWith('ghu_race');
  });

  it('revokes a token minted while another user signed in', async () => {
    const r = rig();
    let release!: () => void;
    r.mint.mockImplementationOnce(async () => {
      await new Promise<void>((res) => (release = res));
      return r.minted('ghu_race', 1_000_000 + HOUR);
    });
    const p = r.broker.token(A, { repo: 'acme/api' });
    await vi.waitFor(() => expect(release).toBeDefined());
    r.setLogin('someone-else');
    await r.broker.revokeAll('sign-in');
    release();
    await expect(p).rejects.toThrow(MSG_ACCESS_CHANGED);
  });

  it.each(['sign-in', 'client-secret', 'client-id'] as const)('revokes a token minted across a revoke-all (%s) even when the same user is still ready', async (cause) => {
    const r = rig();
    let release!: () => void;
    r.mint.mockImplementationOnce(async () => {
      await new Promise<void>((res) => (release = res));
      return r.minted('ghu_race', 1_000_000 + HOUR);
    });
    const p = r.broker.token(A, { repo: 'acme/api' });
    await vi.waitFor(() => expect(release).toBeDefined());
    await r.broker.revokeAll(cause);
    release();
    await expect(p).rejects.toThrow(MSG_ACCESS_CHANGED);
    expect(r.revoke).toHaveBeenCalledWith('ghu_race');
    expect(r.logs.some((l) => l.outcome === 'issued')).toBe(false);
    expect(r.broker.usage(A).outstanding).toBe(0);
  });

  it('a failed revoke is logged and the token dropped (it expires at GitHub)', async () => {
    const r = rig();
    const a = await r.broker.token(A, { repo: 'acme/api' });
    r.revoke.mockRejectedValueOnce(new GithubScopeError(404, 'the token revoke request'));
    expect(await r.broker.revokeToken(A, { token: a.token })).toEqual({ revoked: true });
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoke-failed', repo: 'acme/api', code: '404', login: 'octocat' });
    expect(r.broker.usage(A).outstanding).toBe(0);
  });

  it('counts issues in the last hour only', async () => {
    const r = rig();
    await r.broker.token(A, { repo: 'acme/api' });
    r.tick(HOUR - 1);
    await r.broker.token(A, { repo: 'acme/api' });
    expect(r.broker.usage(A).issuedLastHour).toBe(2);
    r.tick(2);
    expect(r.broker.usage(A).issuedLastHour).toBe(1);
  });
});
