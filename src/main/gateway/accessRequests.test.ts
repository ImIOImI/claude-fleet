import { describe, expect, it, vi } from 'vitest';
import {
  MAX_NETWORK_PENDING_PER_WORKSPACE,
  NETWORK_ASK_TIMEOUT_MS,
  NETWORK_DENY_MEMORY_MS,
  NetworkAccessRequests,
  msgNetworkDenied,
  msgNetworkLocalName,
  msgNetworkNoAnswer,
  msgNetworkPolicyDeny,
  type NetworkAuditEntry,
  type NetworkRequestWorkspace
} from './accessRequests.js';
import { networkAuditRow } from './audit.js';
import { buildGatewayState, grantFacts } from './state.js';
import type { AskEvent } from './control.js';
import type { NetworkAccessRequestView, NetworkGrant } from '../../preload/networkAccess.js';
import { normalizeNetwork, type WorkspaceNetwork } from '../../preload/networkPolicy.js';

const A = 'WS_A';
const MIN = 60_000;

function rig(o: { network?: Partial<WorkspaceNetwork>; kind?: string } = {}) {
  let now = 1_000_000;
  let ids = 0;
  const store: Record<string, { network?: WorkspaceNetwork; networkGrants?: NetworkGrant[] }> = {
    [A]: { network: o.network ? normalizeNetwork(o.network) : undefined }
  };
  const timers: Array<{ at: number; fn: () => void; live: boolean }> = [];
  const logs: NetworkAuditEntry[] = [];
  const pending: NetworkAccessRequestView[][] = [];
  const changed = vi.fn();
  const ws = (id: string): NetworkRequestWorkspace | null =>
    store[id] ? { id, kind: o.kind ?? 'container', name: `name-${id}`, network: store[id].network, networkGrants: store[id].networkGrants } : null;
  const svc = new NetworkAccessRequests({
    readWorkspace: async (id) => ws(id),
    listWorkspaces: async () => Object.keys(store).map((id) => ws(id)!),
    update: async (id, fn) => {
      const cur = ws(id);
      if (!cur) return null;
      const next = fn(cur);
      store[id] = { network: next.network, networkGrants: next.networkGrants };
      return ws(id);
    },
    login: async () => 'octocat',
    changed,
    onPendingChanged: (l) => pending.push(l),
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
    for (const t of [...timers]) if (t.live && t.at <= now) { t.live = false; t.fn(); }
    await flush();
  };
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  const ask = (p: Partial<AskEvent> = {}): AskEvent => ({
    type: 'ask', askId: `ask${++ids}`, workspaceId: A, subject: 'containers', destination: 'pypi.org:443', addresses: ['151.101.0.223'], category: 'internet', at: now, ...p
  });
  return { svc, store, logs, pending, changed, advance, flush, ask, now: () => now };
}

describe('NetworkAccessRequests: gateway asks', () => {
  it('a gatekeeper ask becomes a popup; Allow for 1 hour stores a grant, pushes it and allows', async () => {
    const r = rig();
    const p = r.svc.fromGateway(r.ask());
    await r.flush();
    const [req] = r.svc.pending();
    expect(req).toMatchObject({
      workspaceName: `name-${A}`, subject: 'containers', destination: 'pypi.org:443', host: 'pypi.org', port: 443,
      addresses: ['151.101.0.223'], category: 'internet', reason: null, group: { id: 'pypi' }
    });
    expect(req.timeoutAt - req.createdAt).toBe(NETWORK_ASK_TIMEOUT_MS);
    await r.svc.answer(req.id, { allow: true, duration: '1h', scope: 'exact' });
    await expect(p).resolves.toBe('allow');
    expect(r.store[A].networkGrants).toEqual([
      { id: 'id3', subject: 'containers', patterns: ['pypi.org:443'], label: 'pypi.org:443', expiresAt: r.now() + 60 * MIN, grantedAt: r.now(), grantedBy: 'octocat' }
    ]);
    expect(r.changed).toHaveBeenCalledWith(A, expect.objectContaining({ id: A }), false);
    expect(r.svc.pending()).toEqual([]);
    expect(r.logs.map((l) => l.outcome)).toEqual(['requested', 'approved']);
    expect(r.logs[1]).toMatchObject({ login: 'octocat', duration: '1h', subject: 'containers', destination: 'pypi.org:443', patterns: ['pypi.org:443'] });
  });

  it('the grant reaches gateway state with its subject and expiry, and drops out once expired', async () => {
    const r = rig();
    const p = r.svc.fromGateway(r.ask());
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: '15m', scope: 'group' });
    await p;
    const facts = { id: A, network: normalizeNetwork(undefined), wsGatewayIp: '172.29.3.2', ...grantFacts(r.store[A].networkGrants) };
    const state = buildGatewayState({ revision: 1, windows: false, workspaces: [facts], denyCidrs: [], mcpPort: 7071, dockerPort: 7072, now: r.now() });
    expect(state.workspaces[0].policy.allow).toEqual(
      ['pypi.org:443', '*.pypi.org:443', 'files.pythonhosted.org:443'].map((pattern) => ({ pattern, subject: 'containers', expiresAt: r.now() + 15 * MIN }))
    );
    const later = buildGatewayState({ revision: 2, windows: false, workspaces: [facts], denyCidrs: [], mcpPort: 7071, dockerPort: 7072, now: r.now() + 16 * MIN });
    expect(later.workspaces[0].policy.allow).toEqual([]);
  });

  it('expiry removes the grant, audits it and pushes; revoke does the same at once', async () => {
    const r = rig();
    for (const dest of ['a.example.com:443', 'b.example.com:443']) {
      const p = r.svc.fromGateway(r.ask({ destination: dest }));
      await r.flush();
      await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: '15m', scope: 'exact' });
      await p;
    }
    expect(r.store[A].networkGrants).toHaveLength(2);
    const bId = r.store[A].networkGrants![0].id;
    await r.svc.revokeGrant(A, bId);
    expect(r.store[A].networkGrants!.map((g) => g.label)).toEqual(['a.example.com:443']);
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'revoked', by: 'user', login: 'octocat', destination: 'b.example.com:443' });
    r.changed.mockClear();
    await r.advance(15 * MIN);
    expect(r.store[A].networkGrants).toBeUndefined();
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'expired', by: 'timer', destination: 'a.example.com:443' });
    expect(r.changed).toHaveBeenCalledTimes(1);
  });

  it('a local destination grants its resolved address, never the name, and refuses Forever and wider scopes', async () => {
    const r = rig({ network: normalizeNetwork({ workspace: { internet: 'allow', local: 'ask' } }) });
    const p = r.svc.fromGateway(r.ask({ subject: 'workspace', destination: 'host.docker.internal:5432', addresses: ['192.168.65.254'], category: 'local' }));
    await r.flush();
    const [req] = r.svc.pending();
    expect(req.category).toBe('local');
    expect(req.group).toBeNull();
    await expect(r.svc.answer(req.id, { allow: true, duration: 'forever', scope: 'exact' })).rejects.toThrow(/can’t be allowed forever/);
    await expect(r.svc.answer(req.id, { allow: true, duration: '1h', scope: 'internet' })).rejects.toThrow(/exact address/);
    await r.svc.answer(req.id, { allow: true, duration: '15m', scope: 'exact' });
    await expect(p).resolves.toBe('allow');
    expect(r.store[A].networkGrants![0]).toMatchObject({ subject: 'workspace', patterns: ['192.168.65.254:5432'] });
  });

  it('Forever writes network.allow (the whole internet turns the category to allow), not a grant', async () => {
    const r = rig();
    const p = r.svc.fromGateway(r.ask({ destination: 'example.org:443' }));
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: 'forever', scope: 'exact' });
    await p;
    expect(r.store[A].network!.allow).toEqual([{ pattern: 'example.org:443', subject: 'containers', note: 'approved by octocat' }]);
    expect(r.store[A].networkGrants).toBeUndefined();
    expect(r.changed).toHaveBeenLastCalledWith(A, expect.anything(), true);
    const q = r.svc.fromGateway(r.ask({ destination: 'other.org:443' }));
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: 'forever', scope: 'internet' });
    await q;
    expect(r.store[A].network!.containers.internet).toBe('allow');
  });

  it('a temporary whole-internet grant turns the subject to allow in state until it expires', async () => {
    const r = rig();
    const p = r.svc.fromGateway(r.ask());
    await r.flush();
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: '1h', scope: 'internet' });
    await p;
    const facts = { id: A, network: normalizeNetwork(undefined), wsGatewayIp: '172.29.3.2', ...grantFacts(r.store[A].networkGrants) };
    const s = (now: number) => buildGatewayState({ revision: 1, windows: false, workspaces: [facts], denyCidrs: [], mcpPort: 1, dockerPort: 2, now }).workspaces[0].policy;
    expect(s(r.now()).containers.internet).toBe('allow');
    expect(s(r.now()).allow).toEqual([]);
    expect(s(r.now() + 61 * MIN).containers.internet).toBe('ask');
  });

  it('joins repeat asks; Deny settles all of them and is remembered for 10 minutes', async () => {
    const r = rig();
    const a1 = r.svc.fromGateway(r.ask());
    const a2 = r.svc.fromGateway(r.ask());
    await r.flush();
    expect(r.svc.pending()).toHaveLength(1);
    await r.svc.answer(r.svc.pending()[0].id, { allow: false });
    await expect(Promise.all([a1, a2])).resolves.toEqual(['deny', 'deny']);
    await expect(r.svc.fromGateway(r.ask())).resolves.toBe('deny');
    await expect(r.svc.request(A, { destination: 'pypi.org:443', for: 'containers' })).resolves.toEqual({ granted: false, message: msgNetworkDenied('pypi.org:443') });
    await r.advance(NETWORK_DENY_MEMORY_MS + 1);
    void r.svc.fromGateway(r.ask());
    await r.flush();
    expect(r.svc.pending()).toHaveLength(1);
  });

  it('times out after 120 s without posting a decision; the gateway settling an ask closes the popup', async () => {
    const r = rig();
    const p = r.svc.fromGateway(r.ask());
    await r.flush();
    await r.advance(NETWORK_ASK_TIMEOUT_MS);
    await expect(p).resolves.toBeNull();
    expect(r.logs.at(-1)?.outcome).toBe('timed-out');
    const e = r.ask();
    const q = r.svc.fromGateway(e);
    await r.flush();
    r.svc.gatewaySettled(e.askId, 'timeout');
    await expect(q).resolves.toBeNull();
    expect(r.svc.pending()).toEqual([]);
  });

  it('caps pending destinations per workspace; extra asks go unanswered', async () => {
    const r = rig();
    for (let i = 0; i < MAX_NETWORK_PENDING_PER_WORKSPACE; i++) void r.svc.fromGateway(r.ask({ destination: `h${i}.example.com:443` }));
    await r.flush();
    await expect(r.svc.fromGateway(r.ask({ destination: 'more.example.com:443' }))).resolves.toBeNull();
    expect(r.logs.at(-1)).toMatchObject({ outcome: 'refused', code: 'too-many-pending' });
  });

  it('restore expires overdue grants and schedules the rest', async () => {
    const r = rig();
    r.store[A].networkGrants = [
      { id: 'old', subject: 'workspace', patterns: ['a.com:443'], label: 'a.com:443', expiresAt: r.now() - 1, grantedAt: 0, grantedBy: null },
      { id: 'new', subject: 'workspace', patterns: ['b.com:443'], label: 'b.com:443', expiresAt: r.now() + MIN, grantedAt: 0, grantedBy: null }
    ];
    await r.svc.restore();
    expect(r.store[A].networkGrants!.map((g) => g.id)).toEqual(['new']);
    await r.advance(MIN);
    expect(r.store[A].networkGrants).toBeUndefined();
  });
});

describe('NetworkAccessRequests: request_network_access', () => {
  it('returns granted at once when policy or a grant covers it', async () => {
    const r = rig({ network: { allow: [{ pattern: '10.0.20.10:11434' }] } });
    await expect(r.svc.request(A, { destination: 'example.com:443' })).resolves.toEqual({ granted: true, expiresAt: null });
    await expect(r.svc.request(A, { destination: '10.0.20.10:11434', for: 'containers' })).resolves.toEqual({ granted: true, expiresAt: null });
    expect(r.svc.pending()).toEqual([]);
  });

  it('opens a popup with the reason; a gateway ask for the same destination joins it and adds addresses', async () => {
    const r = rig();
    const p = r.svc.request(A, { destination: 'PyPI.org:443', for: 'containers', reason: 'install test deps' });
    await r.flush();
    expect(r.svc.pending()[0]).toMatchObject({ reason: 'install test deps', addresses: [], destination: 'pypi.org:443' });
    const g = r.svc.fromGateway(r.ask());
    await r.flush();
    expect(r.svc.pending()).toHaveLength(1);
    expect(r.svc.pending()[0].addresses).toEqual(['151.101.0.223']);
    await r.svc.answer(r.svc.pending()[0].id, { allow: true, duration: '3h', scope: 'exact' });
    await expect(p).resolves.toEqual({ granted: true, expiresAt: r.now() + 180 * MIN });
    await expect(g).resolves.toBe('allow');
  });

  it('refuses malformed destinations, denied categories, local names and non-container workspaces', async () => {
    const r = rig();
    await expect(r.svc.request(A, { destination: 'pypi.org' })).resolves.toMatchObject({ granted: false, message: expect.stringContaining('not a host:port') });
    await expect(r.svc.request(A, { destination: '192.168.1.1:80' })).resolves.toEqual({ granted: false, message: msgNetworkPolicyDeny('192.168.1.1:80', 'workspace') });
    const local = rig({ network: normalizeNetwork({ workspace: { internet: 'allow', local: 'ask' } }) });
    await expect(local.svc.request(A, { destination: 'host.docker.internal:5432' })).resolves.toEqual({ granted: false, message: msgNetworkLocalName('host.docker.internal:5432') });
    const lp = local.svc.request(A, { destination: '10.0.20.10:11434', reason: 'model' });
    await local.flush();
    expect(local.svc.pending()[0]).toMatchObject({ category: 'local', addresses: ['10.0.20.10'] });
    await local.advance(NETWORK_ASK_TIMEOUT_MS);
    await expect(lp).resolves.toEqual({ granted: false, message: msgNetworkNoAnswer('10.0.20.10:11434') });
    await expect(rig({ kind: 'local' }).svc.request(A, { destination: 'a.com:443' })).resolves.toMatchObject({ granted: false });
  });
});

describe('networkAuditRow', () => {
  it('records login, destination, subject, duration and patterns', () => {
    const row = networkAuditRow({
      workspaceId: A, destination: 'pypi.org:443', subject: 'containers', outcome: 'approved', duration: '1h',
      patterns: ['pypi.org:443', '*.pypi.org:443'], login: 'octocat', expiresAt: 0, by: 'user'
    });
    expect(row).toEqual({
      source: 'main', type: 'network-access', level: 'info', workspaceId: A,
      message: 'network access approved for pypi.org:443 for containers (pypi.org:443, *.pypi.org:443) for 1h by octocat',
      extra: { destination: 'pypi.org:443', subject: 'containers', outcome: 'approved', duration: '1h', patterns: 'pypi.org:443 *.pypi.org:443', login: 'octocat', expiresAt: '1970-01-01T00:00:00.000Z', by: 'user' }
    });
    expect(networkAuditRow({ workspaceId: A, destination: 'x:1', subject: 'workspace', outcome: 'denied' }).level).toBe('warn');
  });
});
