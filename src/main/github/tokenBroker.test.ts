import { describe, expect, it, vi } from 'vitest';
import { AppTokenError } from '../../host/appToken.js';
import { GithubAppNotInstalledError } from './appClient.js';
import {
  GithubTokenBroker,
  levelPermissions,
  MSG_ACCESS_CHANGED,
  MSG_NOT_CONFIGURED,
  MSG_NOT_CONTAINER,
  msgNotInList,
  msgNotInstalled,
  msgRefused,
  SWEEP_AFTER_MS,
  type TokenBrokerLogEntry,
  type TokenBrokerWorkspace
} from './tokenBroker.js';
import type { GithubAccess } from '../../preload/githubTokenTypes.js';

const A = 'WS_A';
const B = 'WS_B';
const HOUR = 3_600_000;

function rig(o: { access?: Record<string, GithubAccess | undefined>; kinds?: Record<string, string>; configured?: boolean } = {}) {
  let now = 1_000_000;
  let n = 0;
  const access: Record<string, GithubAccess | undefined> = o.access ?? { [A]: { repositories: ['acme/api', 'acme/web'], level: 'write' }, [B]: { repositories: ['acme/api'], level: 'read' } };
  const kinds: Record<string, string> = o.kinds ?? {};
  let configured = o.configured ?? true;
  const mint = vi.fn(async (_repo: string, _p: unknown) => ({ token: `ghs_tok${++n}`, expiresAt: now + HOUR }));
  const revoke = vi.fn(async (_t: string) => true);
  const logs: TokenBrokerLogEntry[] = [];
  const changed = vi.fn();
  const broker = new GithubTokenBroker({
    readWorkspace: async (id): Promise<TokenBrokerWorkspace | null> =>
      id === 'GONE' ? null : { id, kind: kinds[id] ?? 'container', githubAccess: access[id] },
    minter: () => (configured ? { mint } : null),
    revoke,
    now: () => now,
    log: (e) => logs.push(e),
    onTokensChanged: changed
  });
  return {
    broker, mint, revoke, logs, changed, access,
    tick: (ms: number) => (now += ms),
    unconfigure: () => (configured = false)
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
    expect(reply).toEqual({ token: 'ghs_tok1', expiresAt: new Date(1_000_000 + HOUR).toISOString() });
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

  it('refuses when the App is not configured', async () => {
    const r = rig({ configured: false });
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(MSG_NOT_CONFIGURED);
  });

  it('maps GitHub failures to the spec lines', async () => {
    const r = rig();
    r.mint.mockRejectedValueOnce(new GithubAppNotInstalledError('acme'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgNotInstalled('acme'));
    for (const status of [403, 404, 422]) {
      r.mint.mockRejectedValueOnce(new AppTokenError(`GitHub POST → ${status}`, 502, status));
      await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgRefused('acme/api', status));
    }
    r.mint.mockRejectedValueOnce(new AppTokenError('GitHub rate limit; retry in 30 s', 503));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow('claude-fleet: GitHub error for acme/api: GitHub rate limit; retry in 30 s.');
    r.mint.mockRejectedValueOnce(new Error('boom ghs_leak'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow('claude-fleet: GitHub error for acme/api: unexpected error.');
    expect(r.logs.map((l) => l.outcome)).toEqual(['refused', 'refused', 'refused', 'refused', 'error', 'error']);
  });

  it('revokes and refuses a token minted while the access changed', async () => {
    const r = rig();
    let release!: () => void;
    r.mint.mockImplementationOnce(async () => {
      await new Promise<void>((res) => (release = res));
      return { token: 'ghs_race', expiresAt: 1_000_000 + HOUR };
    });
    const p = r.broker.token(A, { repo: 'acme/api' });
    await vi.waitFor(() => expect(release).toBeDefined());
    const prev = r.access[A];
    r.access[A] = { repositories: ['acme/web'], level: 'write' };
    await r.broker.accessChanged(A, r.access[A], prev);
    release();
    await expect(p).rejects.toThrow(MSG_ACCESS_CHANGED);
    expect(r.revoke).toHaveBeenCalledWith('ghs_race');
    expect(r.broker.usage(A).outstanding).toBe(0);
  });

  it('never puts a token in a log entry or an error', async () => {
    const r = rig();
    const { token } = await r.broker.token(A, { repo: 'acme/api' });
    await r.broker.revokeToken(A, { token });
    await r.broker.token(A, { repo: `acme/${token}` }).catch(() => undefined);
    expect(JSON.stringify(r.logs)).not.toContain('ghs_tok1');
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
    r.mint.mockResolvedValueOnce({ token: 'ghs_short', expiresAt: 1_000_000 + 1000 });
    await r.broker.token(A, { repo: 'acme/api' });
    r.tick(2000);
    await r.broker.sweep();
    expect(r.revoke).not.toHaveBeenCalled();
    expect(r.broker.usage(A).outstanding).toBe(0);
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

  it('clearing the App revokes everything', async () => {
    const r = rig();
    await r.broker.token(A, { repo: 'acme/api' });
    await r.broker.token(B, { repo: 'acme/api' });
    await r.broker.revokeAll();
    expect(r.revoke).toHaveBeenCalledTimes(2);
    expect(r.broker.usage(A).outstanding + r.broker.usage(B).outstanding).toBe(0);
  });

  it('a failed revoke is logged and the token dropped (it expires at GitHub)', async () => {
    const r = rig();
    const a = await r.broker.token(A, { repo: 'acme/api' });
    r.revoke.mockRejectedValueOnce(new AppTokenError('GitHub is unreachable', 503));
    expect(await r.broker.revokeToken(A, { token: a.token })).toEqual({ revoked: true });
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoke-failed', repo: 'acme/api' });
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
