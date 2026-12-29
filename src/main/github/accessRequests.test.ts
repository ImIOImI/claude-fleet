import { describe, expect, it, vi } from 'vitest';
import {
  ASK_TIMEOUT_MS,
  DENY_MEMORY_MS,
  GithubAccessRequests,
  MAX_PENDING_PER_WORKSPACE,
  msgTooManyPending,
  msgDenied,
  msgNoAnswer,
  msgPolicyDeny,
  msgVisibility,
  msgLifetimeDenied,
  type AccessAuditEntry,
  type AccessRequestWorkspace
} from './accessRequests.js';
import { accessAuditRow } from './audit.js';
import type { GithubAccess, GithubAccessRequestView, GithubRule, GithubTokenLifetime, RepoVisibility } from '../../preload/githubTokenTypes.js';

const A = 'WS_A';
const B = 'WS_B';
const MIN = 60_000;
const rule = (pattern: string, o: Partial<GithubRule> = {}): GithubRule => ({ pattern, public: true, private: true, level: 'write', expiresAt: null, ...o });

function rig(o: { access?: Record<string, GithubAccess | undefined>; kinds?: Record<string, string>; vis?: Record<string, RepoVisibility>; lifetime?: GithubTokenLifetime } = {}) {
  let now = 1_000_000;
  let ids = 0;
  const access: Record<string, GithubAccess | undefined> = o.access ?? { [A]: { rules: [rule('acme/api')] }, [B]: undefined };
  const kinds = o.kinds ?? {};
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const logs: AccessAuditEntry[] = [];
  const pending: GithubAccessRequestView[][] = [];
  const fresh: GithubAccessRequestView[] = [];
  const changed = vi.fn();
  const visCalls: string[] = [];
  const ws = (id: string): AccessRequestWorkspace | null => (id === 'GONE' ? null : { id, kind: kinds[id] ?? 'container', name: `name-${id}`, githubAccess: access[id] });
  const svc = new GithubAccessRequests({
    readWorkspace: async (id) => ws(id),
    listWorkspaces: async () => [A, B].map((id) => ws(id)!),
    updateWorkspace: async (id, fn) => {
      const cur = ws(id);
      if (!cur) return null;
      access[id] = fn(cur);
      return ws(id);
    },
    ...(o.vis ? { visibility: async (repo: string) => { visCalls.push(repo); const v = o.vis![repo]; if (!v) throw new Error('404'); return v; } } : {}),
    ...(o.lifetime ? { lifetime: async () => o.lifetime! } : {}),
    login: async () => 'octocat',
    tabName: async (_id, session) => (session === 's1' ? 'vpc peering' : null),
    accessChanged: changed,
    onPendingChanged: (l) => pending.push(l),
    onNewRequest: (r) => fresh.push(r),
    log: (e) => logs.push(e),
    now: () => now,
    newId: () => `id${++ids}`,
    setTimer: (fn, ms) => {
      const t = { at: now + ms, fn, live: true };
      timers.push(t);
      return () => (t.live = false);
    }
  });
  const advance = async (ms: number): Promise<void> => {
    now += ms;
    for (const t of timers) if (t.live && t.at <= now) { t.live = false; t.fn(); }
    await new Promise((r) => setTimeout(r, 0));
  };
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  return { svc, access, logs, pending, fresh, changed, advance, flush, visCalls, now: () => now };
}

describe('GithubAccessRequests.ask', () => {
  it('grants at once what a rule already covers, with that rule’s expiry', async () => {
    const r = rig({ access: { [A]: { rules: [rule('t/x', { level: 'read', expiresAt: 2_000_000, id: 'g' }), rule('acme/api')] } } });
    await expect(r.svc.ask(A, { repo: 'Acme/API', level: 'write' })).resolves.toEqual({ granted: true, level: 'write', expiresAt: null });
    await expect(r.svc.ask(A, { repo: 't/x', level: 'read' })).resolves.toEqual({ granted: true, level: 'read', expiresAt: 2_000_000 });
    expect(r.svc.pending()).toEqual([]);
  });

  it('opens one request, shows it, and an approval adds a temporary row first, for the chosen duration', async () => {
    const r = rig({ vis: { 'acme/web': 'private' } });
    const p = r.svc.ask(A, { repo: 'acme/web', level: 'write', op: 'git push', reason: 'route tables', session: 's1' });
    await r.flush();
    const [req] = r.svc.pending();
    expect(req).toMatchObject({ workspaceId: A, workspaceName: `name-${A}`, tabName: 'vpc peering', repo: 'acme/web', op: 'git push', level: 'write', reason: 'route tables', visibility: 'private', ownerScope: { public: true, private: true } });
    expect(req.timeoutAt - req.createdAt).toBe(ASK_TIMEOUT_MS);
    expect(r.fresh).toHaveLength(1);
    await r.svc.answer(req.id, { allow: true, duration: '1h', level: 'write', scope: 'repo' });
    await expect(p).resolves.toEqual({ granted: true, level: 'write', expiresAt: r.now() + 60 * MIN });
    expect(r.access[A]?.rules).toEqual([
      { pattern: 'acme/web', public: true, private: true, level: 'write', expiresAt: r.now() + 60 * MIN, id: 'id2', grantedAt: r.now(), login: 'octocat' },
      rule('acme/api')
    ]);
    expect(r.changed).toHaveBeenCalledWith(A);
    expect(r.svc.pending()).toEqual([]);
    expect(r.pending.at(-1)).toEqual([]);
  });

  it('owner scope grants owner/*, with only the repo’s visibility when a toggle left it out', async () => {
    const r = rig({ access: { [A]: { rules: [rule('imioimi/*', { private: false })] }, [B]: undefined }, vis: { 'imioimi/finances': 'private', 'octo/one': 'public', 'octo/two': 'private' } });
    const p = r.svc.ask(A, { repo: 'ImIOImI/finances' });
    await r.flush();
    expect(r.svc.pending()[0].ownerScope).toEqual({ public: false, private: true });
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: '15m', level: 'read', scope: 'owner' });
    await p;
    expect(r.access[A]?.rules[0]).toMatchObject({ pattern: 'imioimi/*', public: false, private: true, level: 'read' });
    const q = r.svc.ask(B, { repo: 'octo/one' });
    await r.flush();
    expect(r.svc.pending()[0].ownerScope).toEqual({ public: true, private: true });
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: '15m', level: 'read', scope: 'owner' });
    await q;
    await expect(r.svc.ask(B, { repo: 'octo/two', level: 'read' })).resolves.toMatchObject({ granted: true });
  });

  it('dedupes: concurrent attempts for one (workspace, repo) join the pending request', async () => {
    const r = rig();
    const p1 = r.svc.ask(A, { repo: 'acme/web', level: 'read', op: 'git fetch' });
    const p2 = r.svc.ask(A, { repo: 'ACME/web', level: 'write', op: 'git push', reason: 'later reason' });
    const other = r.svc.ask(B, { repo: 'acme/web', level: 'read' });
    await r.flush();
    expect(r.svc.pending()).toHaveLength(2);
    const mine = r.svc.pending().find((x) => x.workspaceId === A)!;
    expect(mine.level).toBe('write');
    expect(mine.reason).toBe('later reason');
    expect(r.fresh).toHaveLength(2);
    await r.svc.answer(mine.id, { allow: true, duration: '3h', level: 'write', scope: 'repo' });
    await expect(p1).resolves.toMatchObject({ granted: true });
    await expect(p2).resolves.toMatchObject({ granted: true });
    expect(r.svc.pending().map((x) => x.workspaceId)).toEqual([B]);
    void other;
  });

  it('times out after 5 minutes with a refusal', async () => {
    const r = rig();
    const p = r.svc.ask(A, { repo: 'acme/web', level: 'read' });
    await r.flush();
    await r.advance(ASK_TIMEOUT_MS);
    await expect(p).resolves.toEqual({ granted: false, message: msgNoAnswer('acme/web') });
    expect(r.svc.pending()).toEqual([]);
    expect(r.logs.map((l) => l.outcome)).toEqual(['requested', 'timed-out']);
  });

  it('remembers a denial for 10 minutes per (workspace, repo)', async () => {
    const r = rig();
    const p = r.svc.ask(A, { repo: 'acme/web', level: 'read' });
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: false });
    await expect(p).resolves.toEqual({ granted: false, message: msgDenied('acme/web') });
    expect(r.svc.recentlyDenied(A, 'Acme/Web')).toBe(true);
    await expect(r.svc.ask(A, { repo: 'acme/web', level: 'read' })).resolves.toEqual({ granted: false, message: msgDenied('acme/web') });
    expect(r.svc.pending()).toEqual([]);
    expect(r.svc.recentlyDenied(B, 'acme/web')).toBe(false);
    await r.advance(DENY_MEMORY_MS);
    expect(r.svc.recentlyDenied(A, 'acme/web')).toBe(false);
    void r.svc.ask(A, { repo: 'acme/web', level: 'read' });
    await r.flush();
    expect(r.svc.pending()).toHaveLength(1);
  });

  it('policy deny refuses without asking, naming a visibility mismatch; allow-read grants read and asks for more', async () => {
    const r = rig({
      access: { [A]: { rules: [rule('imioimi/*', { private: false })], requests: 'deny' }, [B]: { rules: [], requests: 'allow-read' } },
      vis: { 'imioimi/secret': 'private', 'acme/web': 'public', 'any/repo': 'public' }
    });
    await expect(r.svc.ask(A, { repo: 'acme/web', level: 'read' })).resolves.toEqual({ granted: false, message: msgPolicyDeny('acme/web') });
    await expect(r.svc.ask(A, { repo: 'ImIOImI/secret' })).resolves.toEqual({
      granted: false,
      message: "claude-fleet: imioimi/secret is private, and this workspace's imioimi/* rule allows public repos only."
    });
    await expect(r.svc.ask(B, { repo: 'any/repo', level: 'read' })).resolves.toEqual({ granted: true, level: 'read', expiresAt: null });
    void r.svc.ask(B, { repo: 'any/repo', level: 'write' });
    await r.flush();
    expect(r.svc.pending()).toHaveLength(1);
    expect(r.fresh).toHaveLength(1);
    expect(msgVisibility('o/r', 'public', { pattern: 'o/*', public: false, private: true })).toBe(
      "claude-fleet: o/r is public, and this workspace's o/* rule allows private and internal repos only."
    );
  });

  it('a toggle exclusion beats allow-read: refused with the visibility reason, never read, never a popup', async () => {
    const r = rig({
      access: { [A]: { rules: [rule('imioimi/*', { private: false })], requests: 'allow-read' }, [B]: { rules: [rule('imioimi/*', { private: false })] } },
      vis: { 'imioimi/secret': 'private', 'imioimi/fleet': 'public', 'other/repo': 'private' }
    });
    const why = "claude-fleet: imioimi/secret is private, and this workspace's imioimi/* rule allows public repos only.";
    await expect(r.svc.ask(A, { repo: 'imioimi/secret', level: 'read' })).resolves.toEqual({ granted: false, message: why });
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'refused', code: 'visibility-excluded', visibility: 'private' });
    await expect(r.svc.ask(A, { repo: 'other/repo', level: 'read' })).resolves.toEqual({ granted: true, level: 'read', expiresAt: null });
    await expect(r.svc.ask(A, { repo: 'imioimi/fleet', level: 'write' })).resolves.toMatchObject({ granted: true, level: 'write' });
    expect(r.svc.pending()).toEqual([]);
    void r.svc.ask(B, { repo: 'imioimi/secret', level: 'read' });
    await r.flush();
    expect(r.svc.pending().map((x) => x.repo)).toEqual(['imioimi/secret']);
  });

  it('Deny and a recent denial refuse before any visibility lookup a rule does not need', async () => {
    const r = rig({
      access: { [A]: { rules: [rule('acme/api')], requests: 'deny' }, [B]: { rules: [rule('acme/api')] } },
      vis: { 'x/one': 'public', 'x/two': 'public' }
    });
    for (let i = 0; i < 5; i++) await r.svc.ask(A, { repo: `x/n${i}` });
    const p = r.svc.ask(B, { repo: 'x/one' });
    await r.flush();
    expect(r.visCalls).toEqual(['x/one']);
    await r.svc.answer(r.svc.pending()[0].id, { allow: false });
    await p;
    for (let i = 0; i < 5; i++) await expect(r.svc.ask(B, { repo: 'x/one' })).resolves.toEqual({ granted: false, message: msgDenied('x/one') });
    expect(r.visCalls).toEqual(['x/one']);
  });

  it('refuses non-container and malformed requests', async () => {
    const r = rig({ kinds: { [A]: 'local' } });
    await expect(r.svc.ask(A, { repo: 'acme/web' })).resolves.toMatchObject({ granted: false });
    await expect(r.svc.ask(B, { repo: 'not a repo' })).resolves.toMatchObject({ granted: false });
    await expect(r.svc.ask('GONE', { repo: 'a/b' })).resolves.toMatchObject({ granted: false });
    expect(r.svc.pending()).toEqual([]);
  });

  it('Forever adds a permanent rule first, at the chosen level', async () => {
    const r = rig();
    const p = r.svc.ask(A, { repo: 'acme/web', level: 'write-prs' });
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: 'forever', level: 'write-prs', scope: 'repo' });
    await expect(p).resolves.toEqual({ granted: true, level: 'write-prs', expiresAt: null });
    expect(r.access[A]).toEqual({ rules: [rule('acme/web', { level: 'write-prs' }), rule('acme/api')] });
  });

  it('accepts a write-ci request and answer; an unknown level is refused', async () => {
    const r = rig();
    const p = r.svc.ask(A, { repo: 'acme/web', level: 'write-ci' });
    await r.flush();
    const id = r.svc.pending()[0].id;
    expect(r.svc.pending()[0].level).toBe('write-ci');
    await expect(r.svc.answer(id, { allow: true, duration: 'forever', level: 'admin', scope: 'repo' } as never)).rejects.toThrow('Unknown level');
    await r.svc.answer(id, { allow: true, duration: 'forever', level: 'write-ci', scope: 'repo' });
    await expect(p).resolves.toEqual({ granted: true, level: 'write-ci', expiresAt: null });
    expect(r.access[A]).toEqual({ rules: [rule('acme/web', { level: 'write-ci' }), rule('acme/api')] });
  });

  it('a write-prs rule does not cover a write-ci ask; an unknown asked level reads as read', async () => {
    const r = rig();
    r.access[A] = { rules: [rule('acme/web', { level: 'write-prs' })] };
    void r.svc.ask(A, { repo: 'acme/web', level: 'write-ci' });
    await r.flush();
    expect(r.svc.pending().map((x) => x.level)).toEqual(['write-ci']);
    await expect(r.svc.ask(A, { repo: 'acme/web', level: 'admin' })).resolves.toMatchObject({ granted: true, level: 'write-prs' });
  });

  it('Forever on a workspace with no rules creates them', async () => {
    const r = rig();
    const p = r.svc.ask(B, { repo: 'octo/x', level: 'read' });
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: 'forever', level: 'read', scope: 'owner' });
    await p;
    expect(r.access[B]).toEqual({ rules: [rule('octo/*', { level: 'read' })] });
  });

  it('caps distinct pending requests per workspace so an agent cannot flood the popup', async () => {
    const r = rig();
    const asks = Array.from({ length: MAX_PENDING_PER_WORKSPACE }, (_, i) => r.svc.ask(A, { repo: `spam/r${i}` }));
    await r.flush();
    await expect(r.svc.ask(A, { repo: 'spam/extra' })).resolves.toEqual({ granted: false, message: msgTooManyPending('spam/extra') });
    expect(r.svc.pending()).toHaveLength(MAX_PENDING_PER_WORKSPACE);
    expect(r.fresh).toHaveLength(MAX_PENDING_PER_WORKSPACE);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'refused', code: 'too-many-pending', repo: 'spam/extra' });
    const join = r.svc.ask(A, { repo: 'spam/r0', level: 'write' });
    const other = r.svc.ask(B, { repo: 'spam/extra' });
    await r.flush();
    expect(r.svc.pending()).toHaveLength(MAX_PENDING_PER_WORKSPACE + 1);
    await r.advance(ASK_TIMEOUT_MS);
    await Promise.all([...asks, join, other]);
  });

  it('caps concurrent asks that all passed the first check while tab names were read', async () => {
    const r = rig();
    const asks = Array.from({ length: MAX_PENDING_PER_WORKSPACE + 2 }, (_, i) => r.svc.ask(A, { repo: `spam/r${i}`, session: 's1' }));
    await r.flush();
    expect(r.svc.pending()).toHaveLength(MAX_PENDING_PER_WORKSPACE);
    await r.advance(ASK_TIMEOUT_MS);
    const out = await Promise.all(asks);
    expect(out.filter((x) => !x.granted && x.message.includes('already has'))).toHaveLength(2);
  });

  it('a second answer while the first is being written is refused, so a deny cannot race an allow', async () => {
    const r = rig();
    const p = r.svc.ask(A, { repo: 'acme/web' });
    await r.flush();
    const id = r.svc.pending()[0].id;
    const allow = r.svc.answer(id, { allow: true, duration: '1h', level: 'read', scope: 'repo' });
    await expect(r.svc.answer(id, { allow: false })).rejects.toThrow(/already being answered/);
    await allow;
    await expect(p).resolves.toMatchObject({ granted: true });
    expect(r.logs.map((l) => l.outcome)).toEqual(['requested', 'approved']);
  });

  it('the timeout waits for an answer being written instead of reporting no answer alongside the grant', async () => {
    const r = rig();
    const p = r.svc.ask(A, { repo: 'acme/web' });
    await r.flush();
    const allow = r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: '1h', level: 'read', scope: 'repo' });
    await r.advance(ASK_TIMEOUT_MS);
    await allow;
    await expect(p).resolves.toMatchObject({ granted: true });
    expect(r.logs.map((l) => l.outcome)).toEqual(['requested', 'approved']);
  });

  it('rejects an answer for a request that is no longer waiting, or a malformed one', async () => {
    const r = rig();
    await expect(r.svc.answer('nope', { allow: false })).rejects.toThrow(/no longer waiting/);
    void r.svc.ask(A, { repo: 'acme/web' });
    await r.flush();
    const id = r.svc.pending()[0].id;
    await expect(r.svc.answer(id, { allow: true, duration: '2y', level: 'read', scope: 'repo' } as never)).rejects.toThrow();
    expect(r.svc.pending()).toHaveLength(1);
  });
});

describe('GithubAccessRequests temporary rows', () => {
  it('expiry removes the row and revokes its tokens via accessChanged', async () => {
    const r = rig();
    const p = r.svc.ask(A, { repo: 'acme/web', level: 'read' });
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: '15m', level: 'read', scope: 'repo' });
    await p;
    r.changed.mockClear();
    await r.advance(15 * MIN);
    expect(r.access[A]).toEqual({ rules: [rule('acme/api')] });
    expect(r.changed).toHaveBeenCalledWith(A);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'expired', workspaceId: A, repo: 'acme/web', level: 'read', by: 'timer' });
  });

  it('the last row expiring leaves no access', async () => {
    const r = rig({ access: { [A]: { rules: [rule('x/y', { id: 'g', expiresAt: 1_000_000 + MIN })] } } });
    await r.svc.restore();
    await r.advance(MIN);
    expect(r.access[A]).toBeUndefined();
  });

  it('restore schedules stored rows and expires overdue ones at once', async () => {
    const now = 1_000_000;
    const r = rig({ access: { [A]: { rules: [rule('x/old', { id: 'old', expiresAt: now - 1 }), rule('x/live', { id: 'live', expiresAt: now + MIN }), rule('x/perm')] } } });
    await r.svc.restore();
    expect(r.access[A]?.rules.map((x) => x.pattern)).toEqual(['x/live', 'x/perm']);
    await r.advance(MIN);
    expect(r.access[A]?.rules.map((x) => x.pattern)).toEqual(['x/perm']);
    expect(r.logs.filter((l) => l.outcome === 'expired').map((l) => l.repo)).toEqual(['x/old', 'x/live']);
  });

  it('manual revoke removes the row, audits with the login, and revokes tokens', async () => {
    const r = rig({ access: { [A]: { rules: [rule('x/y', { id: 'g1', expiresAt: 9e15, login: 'octocat' }), rule('acme/api')] } } });
    await r.svc.revokeGrant(A, 'g1');
    expect(r.access[A]).toEqual({ rules: [rule('acme/api')] });
    expect(r.changed).toHaveBeenCalledWith(A);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoked', repo: 'x/y', login: 'octocat', by: 'user' });
    await expect(r.svc.revokeGrant(A, 'g1')).resolves.toBeUndefined();
  });

  it('forgetWorkspace refuses its pending requests', async () => {
    const r = rig();
    const p = r.svc.ask(A, { repo: 'acme/web' });
    await r.flush();
    r.svc.forgetWorkspace(A);
    await expect(p).resolves.toMatchObject({ granted: false });
    expect(r.svc.pending()).toEqual([]);
  });
});

describe('access audit', () => {
  it('writes a row for every request, approval, denial, timeout, expiry and revoke, with the login and visibility and never a token', async () => {
    const r = rig({ vis: { 'acme/web': 'internal', 'o/r': 'public' } });
    const p1 = r.svc.ask(A, { repo: 'acme/web', level: 'write', op: 'git push ghu_SECRETtoken123', reason: 'use ghp_abcdefTOKEN please' });
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: '8h', level: 'write', scope: 'owner' });
    await p1;
    const p2 = r.svc.ask(B, { repo: 'o/r' });
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: false });
    await p2;
    expect(r.logs.map((l) => l.outcome)).toEqual(['requested', 'approved', 'requested', 'denied']);
    expect(r.logs[1]).toMatchObject({ login: 'octocat', duration: '8h', level: 'write', pattern: 'acme/*', toggles: 'public+private', visibility: 'internal', by: 'user' });
    expect(r.logs[3]).toMatchObject({ login: 'octocat', by: 'user', visibility: 'public' });
    const rows = r.logs.map(accessAuditRow);
    expect(rows[1]).toMatchObject({ type: 'github-access', workspaceId: A, extra: { outcome: 'approved', duration: '8h', level: 'write', pattern: 'acme/*', login: 'octocat', visibility: 'internal' } });
    const all = JSON.stringify(rows) + JSON.stringify(r.logs) + JSON.stringify(r.pending) + JSON.stringify(r.fresh);
    expect(all).not.toMatch(/ghu_SECRET|ghp_abcdef/);
  });

  it('masks fine-grained PATs in agent-supplied text', async () => {
    const r = rig();
    void r.svc.ask(A, { repo: 'acme/web', op: 'git github_pat_11ABCDEF0123_xyz', reason: 'token github_pat_11ABCDEF0123_secretpart here' });
    await r.flush();
    const all = JSON.stringify(r.logs.map(accessAuditRow)) + JSON.stringify(r.svc.pending());
    expect(all).not.toMatch(/github_pat_|secretpart/);
  });
});

describe('GithubAccessRequests token lifetime', () => {
  const life = { minutes: 15, agentMaxMinutes: 30 };

  it('grants at once a lifetime within the maximum for a covered repo', async () => {
    const r = rig({ lifetime: life });
    await expect(r.svc.ask(A, { repo: 'acme/api', level: 'write', minutes: 30 })).resolves.toMatchObject({ granted: true });
    expect(r.svc.pending()).toEqual([]);
  });

  it('asks for a longer token on a covered repo, and an approval is taken once', async () => {
    const r = rig({ lifetime: life });
    const p = r.svc.ask(A, { repo: 'acme/api', level: 'write', op: 'git push', minutes: 90, session: 's1' });
    await r.flush();
    const [req] = r.svc.pending();
    expect(req).toMatchObject({ kind: 'lifetime', repo: 'acme/api', op: 'git push', tabName: 'vpc peering', lifetime: { minutes: 90, maxMinutes: 30 } });
    expect(r.svc.takeLifetime(A, 'acme/api', 90)).toBe(false);
    await r.svc.answer(req.id, { allow: true, lifetime: true });
    await expect(p).resolves.toMatchObject({ granted: true, level: 'write' });
    expect(r.access[A]?.rules).toEqual([rule('acme/api')]);
    expect(r.svc.takeLifetime(A, 'Acme/API', 90)).toBe(true);
    expect(r.svc.takeLifetime(A, 'acme/api', 90)).toBe(false);
    expect(r.logs.map((l) => l.outcome)).toEqual(['requested', 'approved']);
    expect(r.logs.at(-1)).toMatchObject({ lifetimeMinutes: 90 });
  });

  it('an approval covers the minutes it was for, not more, and lapses after the ask timeout', async () => {
    const r = rig({ lifetime: life });
    const p = r.svc.ask(A, { repo: 'acme/api', minutes: 60 });
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, lifetime: true });
    await p;
    expect(r.svc.takeLifetime(A, 'acme/api', 61)).toBe(false);
    await r.advance(ASK_TIMEOUT_MS + 1);
    expect(r.svc.takeLifetime(A, 'acme/api', 60)).toBe(false);
  });

  it('a denial refuses and is remembered', async () => {
    const r = rig({ lifetime: life });
    const p = r.svc.ask(A, { repo: 'acme/api', minutes: 90 });
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: false });
    await expect(p).resolves.toEqual({ granted: false, message: msgLifetimeDenied('acme/api', 90) });
    await expect(r.svc.ask(A, { repo: 'acme/api', minutes: 90 })).resolves.toEqual({ granted: false, message: msgLifetimeDenied('acme/api', 90) });
    await expect(r.svc.ask(A, { repo: 'acme/api', minutes: 20 })).resolves.toMatchObject({ granted: true });
  });

  it('asks for repo access and the longer token in one popup', async () => {
    const r = rig({ lifetime: life });
    const p = r.svc.ask(A, { repo: 'acme/web', level: 'write', minutes: 90 });
    await r.flush();
    const [req] = r.svc.pending();
    expect(req.kind).toBeUndefined();
    expect(req.lifetime).toEqual({ minutes: 90, maxMinutes: 30 });
    await r.svc.answer(req.id, { allow: true, duration: '1h', level: 'write', scope: 'repo' });
    await expect(p).resolves.toMatchObject({ granted: true });
    expect(r.svc.takeLifetime(A, 'acme/web', 90)).toBe(true);
  });

  it('refuses a longer token when the workspace never asks', async () => {
    const r = rig({ lifetime: life, access: { [A]: { rules: [rule('acme/api')], requests: 'deny' } } });
    await expect(r.svc.ask(A, { repo: 'acme/api', minutes: 90 })).resolves.toMatchObject({ granted: false });
    expect(r.svc.pending()).toEqual([]);
  });

  it('rejects a lifetime answer to an access request', async () => {
    const r = rig({ lifetime: life });
    void r.svc.ask(A, { repo: 'acme/web', level: 'write' });
    await r.flush();
    await expect(r.svc.answer(r.svc.pending()[0].id, { allow: true, lifetime: true })).rejects.toThrow();
  });
});
