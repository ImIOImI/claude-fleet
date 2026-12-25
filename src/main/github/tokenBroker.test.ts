import { describe, expect, it, vi } from 'vitest';
import { GithubScopeError } from './userTokens.js';
import { auditRow } from './audit.js';
import { createTokenJournal, type JournalVault, type TokenJournal } from './tokenJournal.js';
import { READINESS_MESSAGES, type UserSourceResult } from './userSource.js';
import {
  GithubTokenBroker,
  levelPermissions,
  MSG_ACCESS_CHANGED,
  MSG_NOT_CONTAINER,
  MSG_NOT_JOURNALED,
  msgNoAccess,
  msgNotInList,
  msgNotReady,
  msgRefused,
  msgUnauthorized,
  SWEEP_AFTER_MS,
  MAX_REVOKE_ATTEMPTS,
  REVOKE_RETRY_BASE_MS,
  REVOKE_RETRY_MAX_MS,
  type TokenBrokerLogEntry,
  type TokenBrokerWorkspace
} from './tokenBroker.js';
import type { GithubAccess } from '../../preload/githubTokenTypes.js';

const A = 'WS_A';
const B = 'WS_B';
const HOUR = 3_600_000;

type NotReady = Extract<UserSourceResult, { ok: false }>;
const CLIENT = 'Iv23liAAZlpUnK5QwwCB';

function memVault(o: { jitter?: boolean } = {}) {
  const bags = new Map<string, Map<string, string>>();
  let ok = true;
  const pause = (): Promise<void> => new Promise((r) => setTimeout(r, o.jitter ? Math.floor(Math.random() * 3) : 0));
  const vault: JournalVault = {
    isVaultAvailable: async () => ok,
    isDegraded: async () => false,
    getSecret: async (sc, k) => (await pause(), bags.get(sc)?.get(k) ?? null),
    setSecret: async (sc, k, v) => {
      await pause();
      if (!ok) throw new Error('Vault unavailable');
      if (!bags.has(sc)) bags.set(sc, new Map());
      bags.get(sc)!.set(k, v);
    },
    deleteSecret: async (sc, k) => void (await pause(), bags.get(sc)?.delete(k))
  };
  return { vault, setOk: (v: boolean) => (ok = v) };
}

function rig(o: { access?: Record<string, GithubAccess | undefined>; kinds?: Record<string, string>; notReady?: NotReady; vault?: ReturnType<typeof memVault>; journal?: TokenJournal } = {}) {
  let now = 1_000_000;
  let n = 0;
  const access: Record<string, GithubAccess | undefined> = o.access ?? { [A]: { repositories: ['acme/api', 'acme/web'], level: 'write' }, [B]: { repositories: ['acme/api'], level: 'read' } };
  const kinds: Record<string, string> = o.kinds ?? {};
  let notReady: NotReady | null = o.notReady ?? null;
  let login = 'octocat';
  const revoke = vi.fn(async (_t: string) => undefined);
  const minted = (token: string, expiresAt: number) => ({ token, clientId: CLIENT, expiresAt, revoke: () => revoke(token) });
  const mint = vi.fn(async (_repo: string, _p: unknown) => minted(`ghu_tok${++n}`, now + HOUR));
  const logs: TokenBrokerLogEntry[] = [];
  const changed = vi.fn();
  const vault = o.vault ?? memVault();
  const journal = o.journal ?? createTokenJournal(vault.vault);
  const broker = new GithubTokenBroker({
    journal,
    readWorkspace: async (id): Promise<TokenBrokerWorkspace | null> =>
      id === 'GONE' ? null : { id, kind: kinds[id] ?? 'container', githubAccess: access[id] },
    source: async () => (notReady ?? { ok: true, minter: { login, mint } }),
    now: () => now,
    log: (e) => logs.push(e),
    onTokensChanged: changed
  });
  return {
    broker, mint, revoke, logs, changed, access, minted, vault, journal,
    journaled: async () => (await journal.list()).map(([, e]) => e.token).sort(),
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
      { workspaceId: A, repo: 'acme/api', outcome: 'revoked', login: 'octocat', level: 'write', issuedAt: 1_000_000, expiresAt: 1_000_000 + HOUR, revokedAt: 1_005_000, cause: 'op-end', attempt: 1 }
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

  it('a revoke GitHub answers 404 is logged and the token dropped (already invalid)', async () => {
    const r = rig();
    const a = await r.broker.token(A, { repo: 'acme/api' });
    r.revoke.mockRejectedValueOnce(new GithubScopeError(404, 'the token revoke request'));
    expect(await r.broker.revokeToken(A, { token: a.token })).toEqual({ revoked: true });
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoke-failed', repo: 'acme/api', code: '404', login: 'octocat', retry: 'dropped' });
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

describe('GithubTokenBroker journal (D237)', () => {
  it('journals a token, with its client ID, before handing it out', async () => {
    const vault = memVault();
    const inner = createTokenJournal(vault.vault);
    let release!: () => void;
    const added = vi.fn();
    const journal: TokenJournal = {
      ...inner,
      add: async (k, e) => {
        added(e);
        await new Promise<void>((res) => (release = res));
        return inner.add(k, e);
      }
    };
    const r = rig({ vault, journal });
    let handed = false;
    const p = r.broker.token(A, { repo: 'acme/api' }).then((x) => ((handed = true), x));
    await vi.waitFor(() => expect(added).toHaveBeenCalled());
    await new Promise((res) => setTimeout(res, 5));
    expect(handed).toBe(false);
    release();
    const { token } = await p;
    expect(await inner.list()).toEqual([
      [expect.any(String), { token, clientId: CLIENT, workspaceId: A, repo: 'acme/api', login: 'octocat', level: 'write', issuedAt: 1_000_000, expiresAt: 1_000_000 + HOUR }]
    ]);
  });

  it('refuses and revokes a token it cannot journal', async () => {
    const r = rig();
    r.vault.setOk(false);
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(MSG_NOT_JOURNALED);
    expect(r.revoke).toHaveBeenCalledWith('ghu_tok1');
    expect(r.logs.some((l) => l.outcome === 'issued')).toBe(false);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoked', cause: 'not-journaled' });
    expect(r.broker.usage(A).outstanding).toBe(0);
  });

  it('refuses with the readiness message when secret storage is unavailable', async () => {
    const r = rig({ notReady: { ok: false, reason: 'no-vault', message: READINESS_MESSAGES['no-vault'] } });
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgNotReady(READINESS_MESSAGES['no-vault']));
    expect(r.mint).not.toHaveBeenCalled();
    expect(r.logs).toEqual([{ workspaceId: A, repo: 'acme/api', outcome: 'refused', code: 'no-vault' }]);
  });

  it.each([
    ['op end', async (r: ReturnType<typeof rig>, t: string) => void (await r.broker.revokeToken(A, { token: t }))],
    ['undelivered', async (r: ReturnType<typeof rig>, t: string) => r.broker.revokeUndelivered(A, t)],
    ['sweep', async (r: ReturnType<typeof rig>) => (r.tick(SWEEP_AFTER_MS), r.broker.sweep())],
    ['expiry', async (r: ReturnType<typeof rig>) => (r.tick(HOUR), r.broker.sweep())],
    ['access change', async (r: ReturnType<typeof rig>) => r.broker.accessChanged(A, undefined, r.access[A])],
    ['workspace removal', async (r: ReturnType<typeof rig>) => r.broker.forgetWorkspace(A)],
    ['revoke-all', async (r: ReturnType<typeof rig>) => r.broker.revokeAll('sign-out')],
    ['a revoke answered 401', async (r: ReturnType<typeof rig>, t: string) => {
      r.revoke.mockRejectedValueOnce(new GithubScopeError(401, 'the token revoke request'));
      await r.broker.revokeToken(A, { token: t });
    }],
    ['a revoke answered 404', async (r: ReturnType<typeof rig>, t: string) => {
      r.revoke.mockRejectedValueOnce(new GithubScopeError(404, 'the token revoke request'));
      await r.broker.revokeToken(A, { token: t });
    }]
  ])('removes the record on %s', async (_name, act) => {
    const r = rig();
    const { token } = await r.broker.token(A, { repo: 'acme/api' });
    expect(await r.journaled()).toEqual([token]);
    await act(r, token);
    expect(await r.journaled()).toEqual([]);
  });

  it('removes the record of a token refused mid-mint', async () => {
    const r = rig();
    let release!: () => void;
    r.mint.mockImplementationOnce(async () => {
      await new Promise<void>((res) => (release = res));
      return r.minted('ghu_race', 1_000_000 + HOUR);
    });
    const p = r.broker.token(A, { repo: 'acme/api' });
    await vi.waitFor(() => expect(release).toBeDefined());
    await r.broker.revokeAll('client-secret');
    release();
    await expect(p).rejects.toThrow(MSG_ACCESS_CHANGED);
    expect(await r.journaled()).toEqual([]);
  });

  it('keeps the journal equal to what is outstanding under concurrent mints and revokes', async () => {
    const r = rig({ vault: memVault({ jitter: true }) });
    const tokens = await Promise.all(Array.from({ length: 12 }, (_, i) => r.broker.token(i % 2 ? A : B, { repo: 'acme/api' })));
    const ops: Promise<unknown>[] = [];
    for (let i = 0; i < 12; i++) {
      if (i % 3 === 0) ops.push(r.broker.revokeToken(i % 2 ? A : B, { token: tokens[i].token }));
      ops.push(r.broker.token(A, { repo: 'acme/web' }));
    }
    ops.push(r.broker.accessChanged(B, undefined, r.access[B]));
    await Promise.all(ops);
    const outstanding = r.broker.usage(A).outstanding + r.broker.usage(B).outstanding;
    const journaled = await r.journaled();
    expect(journaled).toHaveLength(outstanding);
    const revoked = new Set(r.revoke.mock.calls.map((c) => c[0]));
    expect(journaled.some((t) => revoked.has(t))).toBe(false);
  });
});

describe('GithubTokenBroker.recover (D237)', () => {
  async function previousRun(vault: ReturnType<typeof memVault>) {
    const before = rig({ vault });
    const live = await before.broker.token(A, { repo: 'acme/api' });
    before.mint.mockResolvedValueOnce(before.minted('ghu_short', 1_000_000 + 1000));
    const short = await before.broker.token(B, { repo: 'acme/api' });
    return { live: live.token, short: short.token };
  }

  it('revokes every unexpired journaled token, drops expired ones without a call, and clears the journal', async () => {
    const vault = memVault();
    const { live, short } = await previousRun(vault);
    const after = rig({ vault });
    after.tick(2000);
    const revoke = vi.fn(async (_c: string, _t: string) => 'revoked' as const);
    await after.broker.recover(revoke);
    expect(revoke.mock.calls).toEqual([[CLIENT, live]]);
    expect(revoke).not.toHaveBeenCalledWith(CLIENT, short);
    expect(after.logs).toEqual(
      expect.arrayContaining([
        { workspaceId: A, repo: 'acme/api', outcome: 'revoked', login: 'octocat', level: 'write', issuedAt: 1_000_000, expiresAt: 1_000_000 + HOUR, revokedAt: 1_002_000, cause: 'restart', attempt: 1 },
        { workspaceId: B, repo: 'acme/api', outcome: 'expired', login: 'octocat', level: 'read', issuedAt: 1_000_000, expiresAt: 1_001_000, cause: 'restart' }
      ])
    );
    expect(after.logs).toHaveLength(2);
    expect(await after.journaled()).toEqual([]);
  });

  it('keeps the record when no secret is saved for the client ID, and retries it', async () => {
    const vault = memVault();
    const { live, short } = await previousRun(vault);
    const after = rig({ vault });
    let secret = false;
    const revoke = vi.fn(async () => (secret ? ('revoked' as const) : ('no-secret' as const)));
    await after.broker.recover(revoke);
    expect(after.logs.find((l) => l.workspaceId === A)).toMatchObject({ outcome: 'revoke-failed', code: 'no-secret', cause: 'restart', attempt: 1, retry: 'scheduled' });
    expect(await after.journaled()).toEqual([live, short].sort());
    secret = true;
    after.tick(REVOKE_RETRY_BASE_MS);
    await after.broker.sweep();
    expect(after.logs.find((l) => l.outcome === 'revoked')).toMatchObject({ workspaceId: A, cause: 'restart', attempt: 2 });
    expect(after.logs.find((l) => l.outcome === 'expired')).toMatchObject({ workspaceId: B, cause: 'restart' });
    expect(await after.journaled()).toEqual([]);
  });

  it('keeps the record on a transient GitHub failure; the sweep retries it, then the next start does', async () => {
    const vault = memVault();
    const { live } = await previousRun(vault);
    const after = rig({ vault });
    after.tick(2000);
    const down = vi.fn(async (): Promise<'revoked'> => {
      throw new GithubScopeError(502, 'the token revoke request');
    });
    await after.broker.recover(down);
    expect(after.logs.find((l) => l.workspaceId === A)).toMatchObject({ outcome: 'revoke-failed', code: '502', cause: 'restart', attempt: 1, retry: 'scheduled' });
    expect(await after.journaled()).toEqual([live]);
    after.tick(REVOKE_RETRY_BASE_MS);
    await after.broker.sweep();
    expect(down).toHaveBeenCalledTimes(2);
    expect(await after.journaled()).toEqual([live]);

    const third = rig({ vault });
    third.tick(5000);
    const up = vi.fn(async () => 'revoked' as const);
    await third.broker.recover(up);
    expect(up.mock.calls).toEqual([[CLIENT, live]]);
    expect(await third.journaled()).toEqual([]);
  });

  it('records a 404 (already invalid) and clears the record', async () => {
    const vault = memVault();
    await previousRun(vault);
    const after = rig({ vault });
    await after.broker.recover(async () => {
      throw new GithubScopeError(404, 'the token revoke request');
    });
    expect(after.logs.find((l) => l.workspaceId === A)).toMatchObject({ outcome: 'revoke-failed', code: '404', cause: 'restart', retry: 'dropped' });
    expect(await after.journaled()).toEqual([]);
  });

  it('leaves tokens minted while recovery runs in the journal', async () => {
    const vault = memVault();
    const { live } = await previousRun(vault);
    const after = rig({ vault });
    const releases: Array<() => void> = [];
    const p = after.broker.recover(async () => {
      await new Promise<void>((res) => releases.push(res));
      return 'revoked';
    });
    after.mint.mockResolvedValueOnce(after.minted('ghu_fresh', 1_000_000 + HOUR));
    const fresh = await after.broker.token(A, { repo: 'acme/web' });
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    for (const r of releases) r();
    await p;
    const left = await after.journaled();
    expect(left).toEqual([fresh.token]);
    expect(left).not.toContain(live);
  });

  it('never puts a token in a log entry or audit row', async () => {
    const vault = memVault();
    const { live, short } = await previousRun(vault);
    const after = rig({ vault });
    after.tick(2000);
    await after.broker.recover(async () => 'no-secret');
    await after.broker.recover(async () => 'revoked');
    const dump = JSON.stringify([after.logs, after.logs.map(auditRow)]);
    for (const t of [live, short]) expect(dump).not.toContain(t);
  });
});

describe('GithubTokenBroker revoke retry (D237)', () => {
  const fail = (status: number) => new GithubScopeError(status, 'the token revoke request');
  /** A rig whose tokens live 8 h, like GitHub's. */
  const longRig = () => {
    const r = rig();
    r.mint.mockImplementation(async () => r.minted(`ghu_long${r.mint.mock.calls.length}`, 1_000_000 + 8 * HOUR));
    return r;
  };

  it.each([
    ['a GitHub 5xx', () => fail(503)],
    ['a network error', () => Object.assign(new Error('fetch failed'), { name: 'TypeError' })]
  ])('keeps the record after %s and retries on the sweep with backoff until it succeeds', async (_name, err) => {
    const r = rig();
    const { token } = await r.broker.token(A, { repo: 'acme/api' });
    r.revoke.mockRejectedValueOnce(err()).mockRejectedValueOnce(err());
    expect(await r.broker.revokeToken(A, { token })).toEqual({ revoked: true });
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoke-failed', cause: 'op-end', attempt: 1, retry: 'scheduled' });
    expect(await r.journaled()).toEqual([token]);

    r.tick(REVOKE_RETRY_BASE_MS - 1);
    await r.broker.sweep();
    expect(r.revoke).toHaveBeenCalledTimes(1);

    r.tick(1);
    await r.broker.sweep();
    expect(r.revoke).toHaveBeenCalledTimes(2);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoke-failed', attempt: 2, retry: 'scheduled' });

    r.tick(2 * REVOKE_RETRY_BASE_MS - 1);
    await r.broker.sweep();
    expect(r.revoke).toHaveBeenCalledTimes(2);
    r.tick(1);
    await r.broker.sweep();
    expect(r.revoke).toHaveBeenCalledTimes(3);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoked', cause: 'op-end', attempt: 3 });
    expect(await r.journaled()).toEqual([]);
  });

  it('stops after MAX_REVOKE_ATTEMPTS this run and leaves the record for the next start', async () => {
    const r = longRig();
    const { token } = await r.broker.token(A, { repo: 'acme/api' });
    r.revoke.mockRejectedValue(fail(500));
    await r.broker.revokeAll('sign-out');
    for (let i = 0; i < MAX_REVOKE_ATTEMPTS + 3; i++) {
      r.tick(REVOKE_RETRY_MAX_MS);
      await r.broker.sweep();
    }
    expect(r.revoke).toHaveBeenCalledTimes(MAX_REVOKE_ATTEMPTS);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoke-failed', cause: 'sign-out', attempt: MAX_REVOKE_ATTEMPTS, retry: 'next-start' });
    expect(await r.journaled()).toEqual([token]);
  });

  it('caps the backoff', async () => {
    const r = longRig();
    await r.broker.token(A, { repo: 'acme/api' });
    r.revoke.mockRejectedValue(fail(500));
    await r.broker.forgetWorkspace(A);
    let calls = 1;
    for (let attempt = 1; attempt < MAX_REVOKE_ATTEMPTS; attempt++) {
      r.tick(Math.min(REVOKE_RETRY_BASE_MS * 2 ** (attempt - 1), REVOKE_RETRY_MAX_MS));
      await r.broker.sweep();
      expect(r.revoke).toHaveBeenCalledTimes(++calls);
    }
  });

  it('drops a record whose token expired while retrying, without calling GitHub', async () => {
    const r = rig();
    const { token } = await r.broker.token(A, { repo: 'acme/api' });
    r.revoke.mockRejectedValueOnce(fail(502));
    await r.broker.revokeToken(A, { token });
    r.tick(HOUR);
    await r.broker.sweep();
    expect(r.revoke).toHaveBeenCalledTimes(1);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'expired', cause: 'op-end' });
    expect(await r.journaled()).toEqual([]);
  });

  it('a failed sweep revoke is retried as a sweep', async () => {
    const r = rig();
    await r.broker.token(A, { repo: 'acme/api' });
    r.revoke.mockRejectedValueOnce(fail(500));
    r.tick(SWEEP_AFTER_MS);
    await r.broker.sweep();
    r.tick(REVOKE_RETRY_BASE_MS);
    await r.broker.sweep();
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'swept', cause: 'sweep', attempt: 2 });
    expect(await r.journaled()).toEqual([]);
  });

  it('never runs two attempts for one token at once', async () => {
    const r = rig();
    const { token } = await r.broker.token(A, { repo: 'acme/api' });
    r.revoke.mockRejectedValueOnce(fail(500));
    await r.broker.revokeToken(A, { token });
    let release!: () => void;
    r.revoke.mockImplementationOnce(() => new Promise<undefined>((res) => (release = () => res(undefined))));
    r.tick(REVOKE_RETRY_BASE_MS);
    const first = r.broker.sweep();
    await vi.waitFor(() => expect(release).toBeDefined());
    r.tick(REVOKE_RETRY_MAX_MS);
    await r.broker.sweep();
    release();
    await first;
    expect(r.revoke).toHaveBeenCalledTimes(2);
    expect(await r.journaled()).toEqual([]);
  });

  it('never puts a token in a retry row', async () => {
    const r = longRig();
    const { token } = await r.broker.token(A, { repo: 'acme/api' });
    r.revoke.mockRejectedValue(fail(500));
    await r.broker.revokeToken(A, { token });
    for (let i = 0; i < MAX_REVOKE_ATTEMPTS; i++) {
      r.tick(REVOKE_RETRY_MAX_MS);
      await r.broker.sweep();
    }
    const rows = r.logs.map(auditRow);
    expect(rows.filter((x) => x.extra.retry)).toHaveLength(MAX_REVOKE_ATTEMPTS);
    expect(JSON.stringify([r.logs, rows])).not.toContain(token);
  });
});
