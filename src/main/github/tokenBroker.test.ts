import { describe, expect, it, vi } from 'vitest';
import { clampToRead, GithubScopeError } from './userTokens.js';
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
  msgPermissions,
  msgNotInList,
  msgNotReady,
  msgDenied,
  msgPolicyDeny,
  msgRefused,
  msgUnauthorized,
  SWEEP_AFTER_MS,
  msgAboveAgentMax,
  msgRevokedLifetime,
  msgRevokedSignIn,
  msgRevokedAccess,
  msgRevokedShort,
  MAX_REVOKE_ATTEMPTS,
  REVOKE_RETRY_BASE_MS,
  REVOKE_RETRY_MAX_MS,
  type TokenBrokerLogEntry,
  type TokenBrokerWorkspace
} from './tokenBroker.js';
import type { RepoVisibility, GithubAccess, GithubAccessLevel, GithubRequestPolicy, GithubRule, GithubTokenLifetime } from '../../preload/githubTokenTypes.js';

const rule = (pattern: string, o: Partial<GithubRule> = {}): GithubRule => ({ pattern, public: true, private: true, level: 'write', expiresAt: null, ...o });
const acc = (level: GithubAccessLevel, patterns: string[], requests?: GithubRequestPolicy): GithubAccess => ({ rules: patterns.map((p) => rule(p, { level })), ...(requests ? { requests } : {}) });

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

function rig(o: { access?: Record<string, GithubAccess | undefined>; vis?: Record<string, RepoVisibility | number>; kinds?: Record<string, string>; notReady?: NotReady; vault?: ReturnType<typeof memVault>; journal?: TokenJournal; denied?: Set<string>; lifetime?: GithubTokenLifetime; takeLifetime?: (ws: string, repo: string, minutes: number) => boolean; short?: Record<string, number> } = {}) {
  let now = 1_000_000;
  let n = 0;
  const access: Record<string, GithubAccess | undefined> = o.access ?? { [A]: acc('write', ['acme/api', 'acme/web']), [B]: acc('read', ['acme/api']) };
  const kinds: Record<string, string> = o.kinds ?? {};
  const vis: Record<string, RepoVisibility | number> = o.vis ?? {};
  const visLookup = vi.fn(async (repo: string): Promise<RepoVisibility> => {
    const v = vis[repo];
    if (typeof v === 'number') throw new GithubScopeError(v, 'the repository visibility request');
    if (!v) throw new GithubScopeError(404, 'the repository visibility request');
    return v;
  });
  let notReady: NotReady | null = o.notReady ?? null;
  let login = 'octocat';
  const revoke = vi.fn(async (_t: string) => undefined);
  const minted = (token: string, expiresAt: number) => ({ token, clientId: CLIENT, expiresAt, revoke: () => revoke(token) });
  const mint = vi.fn(async (_repo: string, _p: unknown) => minted(`ghu_tok${++n}`, now + HOUR));
  const logs: TokenBrokerLogEntry[] = [];
  const changed = vi.fn();
  const scheduled: number[] = [];
  const vault = o.vault ?? memVault();
  const journal = o.journal ?? createTokenJournal(vault.vault);
  const broker = new GithubTokenBroker({
    journal,
    readWorkspace: async (id): Promise<TokenBrokerWorkspace | null> =>
      id === 'GONE' ? null : { id, kind: kinds[id] ?? 'container', githubAccess: access[id] },
    source: async () => (notReady ?? { ok: true, minter: { login, mint } }),
    now: () => now,
    log: (e) => logs.push(e),
    onTokensChanged: changed,
    visibility: visLookup,
    ...(o.lifetime ? { lifetime: async () => o.lifetime! } : {}),
    ...(o.short ? { shortLifetimeSeconds: (ws: string) => o.short![ws] ?? null, scheduleSweep: (at: number) => void scheduled.push(at) } : {}),
    ...(o.denied || o.takeLifetime
      ? {
          requests: {
            recentlyDenied: (ws: string, repo: string) => o.denied?.has(`${ws} ${repo}`) ?? false,
            ...(o.takeLifetime ? { takeLifetime: o.takeLifetime } : {})
          }
        }
      : {})
  });
  return {
    broker, mint, revoke, logs, changed, access, vis, visLookup, minted, vault, journal, scheduled,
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
    expect(levelPermissions('write-ci')).toEqual({
      contents: 'write', metadata: 'read', pull_requests: 'write', issues: 'write', checks: 'read', actions: 'write', statuses: 'read', workflows: 'write'
    });
  });

  it('clamps write-ci on a read-only repo to read without workflows', () => {
    expect(clampToRead(levelPermissions('write-ci'))).toEqual({
      contents: 'read', metadata: 'read', pull_requests: 'read', issues: 'read', checks: 'read', actions: 'read', statuses: 'read'
    });
  });
});

describe('GithubTokenBroker.token', () => {
  it('mints one repo at the workspace level and counts it', async () => {
    const r = rig();
    const reply = await r.broker.token(A, { repo: 'Acme/API.git' });
    expect(reply).toEqual({ token: 'ghu_tok1', expiresAt: new Date(1_000_000 + HOUR).toISOString(), revokeAt: new Date(1_000_000 + SWEEP_AFTER_MS).toISOString() });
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
    r.access[A] = acc('write', ['acme/web']);
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgNotInList('acme/api'));
    r.access[A] = undefined;
    await expect(r.broker.token(A, { repo: 'acme/web' })).rejects.toThrow(msgNotInList('acme/web'));
    expect(r.mint).not.toHaveBeenCalled();
    expect(r.logs.every((l) => l.outcome === 'refused')).toBe(true);
  });

  it('masks token-shaped text echoed from a malformed repo, fine-grained PATs included', async () => {
    const r = rig();
    await expect(r.broker.token(A, { repo: 'x github_pat_11ABCDEF0123_secretpart' })).rejects.toThrow(/gh\?_…/);
    await expect(r.broker.token(A, { repo: 'ghp_classicSECRET' })).rejects.toThrow(/gh\?_…/);
    expect(JSON.stringify(r.logs)).not.toMatch(/github_pat_|secretpart|classicSECRET/);
  });

  it('refuses local, remote and unknown callers', async () => {
    const r = rig({ kinds: { L: 'local', R: 'remote' }, access: { L: acc('write', ['acme/api']), R: acc('write', ['acme/api']) } });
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
    r.mint.mockRejectedValueOnce(new GithubScopeError(404, 'the token scope request'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgNoAccess('acme/api', 'octocat'));
    expect(msgNoAccess('acme/api', 'octocat')).toBe("claude-fleet: the GitHub App isn't installed on acme, or octocat doesn't have access to acme/api.");
    r.mint.mockRejectedValueOnce(new GithubScopeError(403, 'the token scope request'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgRefused('acme/api', 403));
    r.mint.mockRejectedValueOnce(new GithubScopeError(422, 'the token scope request'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgPermissions('acme/api', 'write', levelPermissions('write')));
    r.mint.mockRejectedValueOnce(new GithubScopeError(401, 'the token scope request'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgUnauthorized('acme/api'));
    r.mint.mockRejectedValueOnce(new GithubScopeError(500, 'the token scope request'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow('claude-fleet: GitHub error for acme/api: GitHub answered 500 to the token scope request.');
    r.mint.mockRejectedValueOnce(new Error('boom ghu_leak'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow('claude-fleet: GitHub error for acme/api: unexpected error.');
    expect(r.logs.map((l) => [l.outcome, l.code])).toEqual([
      ['refused', '404'], ['refused', '403'], ['refused', '422'], ['refused', '401'], ['error', '500'], ['error', 'Error']
    ]);
    expect(msgRefused('x', 403)).toBe('claude-fleet: GitHub refused a token for x: 403.');
  });

  it('a 403 or 422 about permissions names the level and the permissions it asked for', async () => {
    const r = rig({ access: { [A]: acc('write-ci', ['acme/api']) } });
    const gm = 'The permissions requested are not granted to this installation.';
    for (const status of [403, 422]) {
      r.mint.mockRejectedValueOnce(new GithubScopeError(status, 'the token scope request', gm));
      await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgPermissions('acme/api', 'write-ci', levelPermissions('write-ci'), gm));
    }
    expect(msgPermissions('acme/api', 'write-ci', levelPermissions('write-ci'), gm)).toBe(
      'claude-fleet: GitHub refused a write-ci token for acme/api: the GitHub App installation on acme or your sign-in doesn\'t grant ' +
        'contents: write, issues: write, metadata: read, pull_requests: write, checks: read, actions: write, statuses: read, workflows: write. ' +
        "Check the App's repository permissions, accept any pending permission change on the installation, or sign in again in Settings → Account. " +
        'GitHub said: The permissions requested are not granted to this installation.'
    );
    expect(r.logs.map((l) => [l.outcome, l.code, l.level, l.githubMessage])).toEqual([
      ['refused', '403', 'write-ci', gm], ['refused', '422', 'write-ci', gm]
    ]);
    expect(auditRow(r.logs[0]).extra).toMatchObject({ code: '403', githubMessage: gm });
  });

  it('a 422 for an App missing statuses: read on an installation covering every repo names the permissions, not the install', async () => {
    const r = rig({ access: { [A]: acc('write-prs', ['acme/api']) } });
    for (const gm of ['The permissions requested are not granted to this installation.', undefined]) {
      r.mint.mockRejectedValueOnce(new GithubScopeError(422, 'the token scope request', gm));
      const err = await r.broker.token(A, { repo: 'acme/api' }).catch((e: Error) => e);
      expect(String(err)).toContain('statuses: read');
      expect(String(err)).not.toContain("isn't installed");
    }
  });

  it('names the clamped permissions for a read-only repo', async () => {
    const r = rig({ access: { [A]: acc('write-ci', ['SumerSports/claude-fleet-loadouts']) } });
    r.mint.mockRejectedValueOnce(new GithubScopeError(422, 'the token scope request', 'Permission denied'));
    await expect(r.broker.token(A, { repo: 'SumerSports/claude-fleet-loadouts' })).rejects.toThrow(/doesn't grant contents: read, issues: read, metadata: read, pull_requests: read, checks: read, actions: read, statuses: read\./);
  });

  it('a "not installed" refusal keeps the install line; any other 403 or 422 is refused with GitHub\'s message', async () => {
    const r = rig();
    r.mint.mockRejectedValueOnce(new GithubScopeError(403, 'the token scope request', 'The GitHub App is not installed on this account.'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow(msgNoAccess('acme/api', 'octocat'));
    r.mint.mockRejectedValueOnce(new GithubScopeError(422, 'the token scope request', 'Invalid target.'));
    await expect(r.broker.token(A, { repo: 'acme/api' })).rejects.toThrow('claude-fleet: GitHub refused a token for acme/api: 422 (Invalid target).');
    expect(r.logs.map((l) => [l.code, l.githubMessage])).toEqual([
      ['403', 'The GitHub App is not installed on this account.'], ['422', 'Invalid target.']
    ]);
  });

  it('audits issue and revoke with workspace, repo, level, login and times, never the token', async () => {
    const r = rig();
    const { token } = await r.broker.token(A, { repo: 'acme/api' });
    r.tick(5000);
    await r.broker.revokeToken(A, { token });
    expect(r.logs).toEqual([
      { workspaceId: A, repo: 'acme/api', outcome: 'issued', login: 'octocat', level: 'write', issuedAt: 1_000_000, expiresAt: 1_000_000 + HOUR, lifetimeMinutes: 15 },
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
    r.access[A] = acc('write', ['acme/web']);
    await r.broker.accessChanged(A, r.access[A]);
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

describe('GithubTokenBroker rules and requests', () => {
  it('mints for a repo a wildcard covers, scoped to that one repo', async () => {
    const r = rig({ access: { [A]: acc('write', ['acme/*', 'octo/svc-*']) } });
    await r.broker.token(A, { repo: 'Acme/Anything' });
    expect(r.mint).toHaveBeenLastCalledWith('acme/anything', levelPermissions('write'));
    await r.broker.token(A, { repo: 'octo/svc-api' });
    expect(r.mint).toHaveBeenLastCalledWith('octo/svc-api', levelPermissions('write'));
    await expect(r.broker.token(A, { repo: 'octo/web' })).rejects.toThrow(msgNotInList('octo/web'));
  });

  it('mints at the level of the first live matching rule; expired rows give nothing', async () => {
    const r = rig({
      access: { [A]: { rules: [rule('acme/api', { level: 'write-prs', expiresAt: 1_000_000 + HOUR, id: 'g' }), rule('old/*', { level: 'read', expiresAt: 1, id: 'h' }), rule('acme/*', { level: 'read' })] } }
    });
    await r.broker.token(A, { repo: 'acme/api' });
    expect(r.mint).toHaveBeenLastCalledWith('acme/api', levelPermissions('write-prs'));
    await r.broker.token(A, { repo: 'acme/web' });
    expect(r.mint).toHaveBeenLastCalledWith('acme/web', levelPermissions('read'));
    await expect(r.broker.token(A, { repo: 'old/x' })).rejects.toThrow(msgNotInList('old/x'));
  });

  it('asks instead of refusing when the workspace asks, and only once per command', async () => {
    const r = rig({ access: { [A]: acc('read', ['acme/api']) }, denied: new Set() });
    await expect(r.broker.tokenOrAsk(A, { repo: 'acme/web', level: 'read' })).resolves.toEqual({ ask: true });
    await expect(r.broker.tokenOrAsk(A, { repo: 'acme/api', level: 'write' })).resolves.toEqual({ ask: true });
    // After the answer: whatever coverage there is, at its own level.
    await expect(r.broker.tokenOrAsk(A, { repo: 'acme/api', level: 'write', asked: true })).resolves.toMatchObject({ token: expect.any(String) });
    expect(r.mint).toHaveBeenLastCalledWith('acme/api', levelPermissions('read'));
    await expect(r.broker.tokenOrAsk(A, { repo: 'acme/web', asked: true })).rejects.toThrow(msgNotInList('acme/web'));
    // Without a level (older helpers), any coverage is enough.
    await expect(r.broker.tokenOrAsk(A, { repo: 'acme/api' })).resolves.toMatchObject({ token: expect.any(String) });
  });

  it('a write-ci rule mints write-ci for the helpers\' write-prs guess; write-prs coverage asks for write-ci', async () => {
    const r = rig({ access: { [A]: { rules: [rule('acme/api', { level: 'write-ci' }), rule('acme/web', { level: 'write-prs' })] } }, denied: new Set() });
    await r.broker.tokenOrAsk(A, { repo: 'acme/api', level: 'write-prs' });
    expect(r.mint).toHaveBeenLastCalledWith('acme/api', levelPermissions('write-ci'));
    await expect(r.broker.tokenOrAsk(A, { repo: 'acme/web', level: 'write-ci' })).resolves.toEqual({ ask: true });
  });

  it('a recent denial or the deny policy refuses without asking', async () => {
    const r = rig({ access: { [A]: acc('write', ['acme/api']), [B]: acc('write', ['acme/api'], 'deny') }, denied: new Set([`${A} acme/web`]) });
    await expect(r.broker.tokenOrAsk(A, { repo: 'acme/web' })).rejects.toThrow(msgDenied('acme/web'));
    await expect(r.broker.tokenOrAsk(B, { repo: 'acme/web' })).rejects.toThrow(msgPolicyDeny('acme/web'));
    expect(r.logs.map((l) => l.code)).toEqual(['recently-denied', 'policy-deny']);
  });

  it('allow-read mints read for any repo without asking', async () => {
    const r = rig({ access: { [A]: acc('write', [], 'allow-read') }, denied: new Set() });
    await r.broker.tokenOrAsk(A, { repo: 'any/repo', level: 'read' });
    expect(r.mint).toHaveBeenLastCalledWith('any/repo', levelPermissions('read'));
    await expect(r.broker.tokenOrAsk(A, { repo: 'any/repo', level: 'write' })).resolves.toEqual({ ask: true });
  });

  it('allow-read never reaches a repo a rule’s toggles leave out: refused with the reason, not asked', async () => {
    const r = rig({ access: { [A]: { rules: [rule('imioimi/*', { private: false })], requests: 'allow-read' } }, vis: { 'imioimi/secret': 'private', 'imioimi/fleet': 'public' }, denied: new Set() });
    await expect(r.broker.tokenOrAsk(A, { repo: 'imioimi/secret', level: 'read' })).rejects.toThrow(
      "claude-fleet: imioimi/secret is private, and this workspace's imioimi/* rule allows public repos only."
    );
    await expect(r.broker.tokenOrAsk(A, { repo: 'imioimi/secret' })).rejects.toThrow(/is private/);
    expect(r.mint).not.toHaveBeenCalled();
    await r.broker.tokenOrAsk(A, { repo: 'other/repo', level: 'read' });
    expect(r.mint).toHaveBeenLastCalledWith('other/repo', levelPermissions('read'));
  });

  it('allow-read: a repo that turns private under a public-only rule loses its read token', async () => {
    const r = rig({ access: { [A]: { rules: [rule('imioimi/*', { private: false, level: 'read' })], requests: 'allow-read' } }, vis: { 'imioimi/x': 'public' } });
    const t = await r.broker.token(A, { repo: 'imioimi/x' });
    await r.broker.visibilityChanged('imioimi/x', 'private');
    expect(r.revoke.mock.calls.map((c) => c[0])).toEqual([t.token]);
  });

  it('a rule change revokes only tokens the new rules no longer reach', async () => {
    const tmp = rule('x/*', { level: 'write', expiresAt: 9e15, id: 'g' });
    const r = rig({ access: { [A]: { rules: [tmp, rule('acme/api')] } } });
    const api = await r.broker.token(A, { repo: 'acme/api' });
    const x = await r.broker.token(A, { repo: 'x/y' });
    await r.broker.accessChanged(A, { rules: [{ ...tmp, level: 'write-prs' }, rule('acme/api')] });
    expect(r.revoke).not.toHaveBeenCalled();
    await r.broker.accessChanged(A, { rules: [rule('acme/api')] });
    expect(r.revoke.mock.calls.map((c) => c[0])).toEqual([x.token]);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoked', cause: 'access', repo: 'x/y' });
    void api;
  });
});

describe('GithubTokenBroker visibility toggles', () => {
  const imi = (): Record<string, GithubAccess | undefined> => ({ [A]: { rules: [rule('imioimi/*', { private: false })] }, [B]: { rules: [rule('imioimi/*')] } });

  it('checks visibility only for one-toggle rules, and mints when it matches', async () => {
    const r = rig({ access: imi(), vis: { 'imioimi/fleet': 'public' } });
    await r.broker.token(A, { repo: 'ImIOImI/fleet' });
    expect(r.visLookup).toHaveBeenCalledWith('imioimi/fleet');
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'issued', visibility: 'public' });
    r.visLookup.mockClear();
    await r.broker.token(B, { repo: 'imioimi/fleet' });
    expect(r.visLookup).not.toHaveBeenCalled();
  });

  it('refuses a repo the toggles leave out, naming the reason', async () => {
    const r = rig({ access: imi(), vis: { 'imioimi/secret': 'private', 'imioimi/corp': 'internal' } });
    await expect(r.broker.token(A, { repo: 'imioimi/secret' })).rejects.toThrow(
      "claude-fleet: imioimi/secret is private, and this workspace's imioimi/* rule allows public repos only."
    );
    await expect(r.broker.token(A, { repo: 'imioimi/corp' })).rejects.toThrow(/imioimi\/corp is internal/);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'refused', code: 'visibility-excluded', visibility: 'internal' });
    expect(r.mint).not.toHaveBeenCalled();
  });

  it('a 404 or 403 from the visibility check is no access: refused, nothing minted', async () => {
    const r = rig({ access: imi(), vis: { 'imioimi/gone': 404, 'imioimi/forbidden': 403 } });
    await expect(r.broker.token(A, { repo: 'imioimi/gone' })).rejects.toThrow(msgNoAccess('imioimi/gone', 'octocat'));
    await expect(r.broker.token(A, { repo: 'imioimi/forbidden' })).rejects.toThrow(msgNoAccess('imioimi/forbidden', 'octocat'));
    expect(r.logs.map((l) => l.code)).toEqual(['visibility-404', 'visibility-403']);
    expect(r.mint).not.toHaveBeenCalled();
  });

  it('a visibility change revokes the tokens no rule allows any more', async () => {
    const r = rig({ access: imi(), vis: { 'imioimi/fleet': 'public' } });
    const a = await r.broker.token(A, { repo: 'imioimi/fleet' });
    const b = await r.broker.token(B, { repo: 'imioimi/fleet' });
    await r.broker.visibilityChanged('imioimi/fleet', 'private');
    expect(r.revoke.mock.calls.map((c) => c[0])).toEqual([a.token]);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoked', cause: 'visibility', workspaceId: A });
    expect(r.broker.usage(B).outstanding).toBe(1);
    void b;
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
    await r.broker.accessChanged(A, acc('write', ['acme/web']));
    expect(r.revoke.mock.calls.map((c) => c[0])).toEqual([api.token]);
    await r.broker.accessChanged(A, acc('read', ['acme/web']));
    expect(r.revoke.mock.calls.map((c) => c[0])).toEqual([api.token, web.token]);
    expect(r.broker.usage(B).outstanding).toBe(1);
    await r.broker.accessChanged(B, undefined);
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
    ['access change', async (r: ReturnType<typeof rig>) => r.broker.accessChanged(A, undefined)],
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
    ops.push(r.broker.accessChanged(B, undefined));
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

describe('GithubTokenBroker token lifetime', () => {
  const MIN = 60_000;

  it('sweeps each token at the workspace lifetime and says when in the reply', async () => {
    const r = rig({ lifetime: { minutes: 5, agentMaxMinutes: 30 } });
    const t = await r.broker.token(A, { repo: 'acme/api' });
    expect(t.revokeAt).toBe(new Date(1_000_000 + 5 * MIN).toISOString());
    r.tick(5 * MIN - 1000);
    await r.broker.sweep();
    expect(r.revoke).not.toHaveBeenCalled();
    r.tick(1000);
    await r.broker.sweep();
    expect(r.revoke).toHaveBeenCalledWith(t.token);
  });

  it('gives an agent the minutes it asks for, up to the maximum', async () => {
    const r = rig({ lifetime: { minutes: 5, agentMaxMinutes: 30 } });
    const t = await r.broker.token(A, { repo: 'acme/api', minutes: 30 });
    expect(t.revokeAt).toBe(new Date(1_000_000 + 30 * MIN).toISOString());
    r.tick(29 * MIN);
    await r.broker.sweep();
    expect(r.revoke).not.toHaveBeenCalled();
    expect(r.logs.find((l) => l.outcome === 'issued')).toMatchObject({ lifetimeMinutes: 30 });
  });

  it('never keeps a token past its GitHub expiry', async () => {
    const r = rig({ lifetime: { minutes: 5, agentMaxMinutes: 120 } });
    const t = await r.broker.token(A, { repo: 'acme/api', minutes: 90 });
    expect(t.revokeAt).toBe(new Date(1_000_000 + HOUR).toISOString());
  });

  it('asks the user for more than the maximum, then mints once approved', async () => {
    const approved = new Set<string>();
    const take = vi.fn((ws: string, repo: string, minutes: number) => approved.delete(`${ws} ${repo} ${minutes}`));
    const r = rig({ lifetime: { minutes: 15, agentMaxMinutes: 30 }, takeLifetime: take });
    expect(await r.broker.tokenOrAsk(A, { repo: 'acme/api', minutes: 45 })).toEqual({ ask: true, lifetime: true });
    expect(r.mint).not.toHaveBeenCalled();
    await expect(r.broker.tokenOrAsk(A, { repo: 'acme/api', minutes: 45, asked: true })).rejects.toThrow(msgAboveAgentMax('acme/api', 45, 30));
    approved.add(`${A} acme/api 45`);
    const t = await r.broker.tokenOrAsk(A, { repo: 'acme/api', minutes: 45, asked: true });
    expect('token' in t && t.revokeAt).toBe(new Date(1_000_000 + 45 * MIN).toISOString());
    expect(take).toHaveBeenLastCalledWith(A, 'acme/api', 45);
  });

  it('refuses more than the maximum when nothing can ask', async () => {
    const r = rig({ lifetime: { minutes: 15, agentMaxMinutes: 30 } });
    await expect(r.broker.token(A, { repo: 'acme/api', minutes: 31 })).rejects.toThrow(msgAboveAgentMax('acme/api', 31, 30));
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'refused', code: 'above-agent-max' });
  });

  it('ignores an unreadable request', async () => {
    const r = rig({ lifetime: { minutes: 5, agentMaxMinutes: 30 } });
    const t = await r.broker.token(A, { repo: 'acme/api', minutes: '1h' });
    expect(t.revokeAt).toBe(new Date(1_000_000 + 5 * MIN).toISOString());
  });

  it('tells the helper why a token was already revoked: the lifetime ran out', async () => {
    const r = rig({ lifetime: { minutes: 5, agentMaxMinutes: 30 } });
    const t = await r.broker.token(A, { repo: 'acme/api' });
    r.tick(5 * MIN);
    await r.broker.sweep();
    expect(await r.broker.revokeToken(A, { token: t.token })).toEqual({ revoked: false, message: msgRevokedLifetime('acme/api', 5, 30) });
    expect(msgRevokedLifetime('acme/api', 5, 30)).toContain('CLAUDE_FLEET_GH_TOKEN_MINUTES=');
    expect(await r.broker.revokeToken(B, { token: t.token })).toEqual({ revoked: false });
  });

  it('tells the helper about a sign-in change or an access change', async () => {
    const r = rig();
    const a = await r.broker.token(A, { repo: 'acme/api' });
    await r.broker.revokeAll('sign-out');
    expect(await r.broker.revokeToken(A, { token: a.token })).toEqual({ revoked: false, message: msgRevokedSignIn('acme/api') });
    const b = await r.broker.token(A, { repo: 'acme/web' });
    await r.broker.accessChanged(A, acc('write', ['acme/api']));
    expect(await r.broker.revokeToken(A, { token: b.token })).toEqual({ revoked: false, message: msgRevokedAccess('acme/web') });
  });

  it('says nothing for a token its own operation ended', async () => {
    const r = rig();
    const t = await r.broker.token(A, { repo: 'acme/api' });
    expect(await r.broker.revokeToken(A, { token: t.token })).toEqual({ revoked: true });
    expect(await r.broker.revokeToken(A, { token: t.token })).toEqual({ revoked: false });
  });
});

describe('GithubTokenBroker short lifetime (set_credential_lifetime)', () => {
  it('caps the lifetime at the override in seconds and schedules a sweep for it', async () => {
    const r = rig({ lifetime: { minutes: 15, agentMaxMinutes: 120 }, short: { [A]: 30 } });
    const t = await r.broker.token(A, { repo: 'acme/api', minutes: 60 });
    expect(t.revokeAt).toBe(new Date(1_000_000 + 30_000).toISOString());
    expect(r.scheduled).toEqual([1_000_000 + 30_000]);
    expect(r.logs.find((l) => l.outcome === 'issued')).toMatchObject({ lifetimeSeconds: 30 });
    r.tick(29_000);
    await r.broker.sweep();
    expect(r.revoke).not.toHaveBeenCalled();
    r.tick(1000);
    await r.broker.sweep();
    expect(r.revoke).toHaveBeenCalledWith(t.token);
  });

  it('never asks the user for a longer token while the override makes it short anyway', async () => {
    const take = vi.fn(() => false);
    const r = rig({ lifetime: { minutes: 15, agentMaxMinutes: 30 }, takeLifetime: take, short: { [A]: 30 } });
    const t = await r.broker.tokenOrAsk(A, { repo: 'acme/api', minutes: 90 });
    expect('token' in t).toBe(true);
    expect(take).not.toHaveBeenCalled();
  });

  it('leaves other workspaces alone', async () => {
    const r = rig({ short: { [A]: 30 } });
    const t = await r.broker.token(B, { repo: 'acme/api' });
    expect(t.revokeAt).toBe(new Date(1_000_000 + SWEEP_AFTER_MS).toISOString());
  });

  it('says the short test lifetime revoked it, and how to stop', async () => {
    const r = rig({ short: { [A]: 30 } });
    const t = await r.broker.token(A, { repo: 'acme/api' });
    r.tick(30_000);
    await r.broker.sweep();
    const reply = await r.broker.revokeToken(A, { token: t.token });
    expect(reply).toEqual({ revoked: false, message: msgRevokedShort('acme/api', 30) });
    expect(reply.message).toMatch(/set_credential_lifetime/);
    expect(reply.message).toMatch(/clear_credential_lifetime/);
  });
});
