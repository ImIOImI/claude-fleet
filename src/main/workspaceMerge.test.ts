import { describe, expect, it } from 'vitest';
import { isDaemonConnectError, mergeWorkspaces } from './workspaceMerge.js';
import type { Workspace, WorkspaceSpec, WorkspaceState } from './workspaces.js';

const MIRROR = { default: 'off' } as never; // shape only matters to passthrough

function spec(id: string, kind: 'container' | 'local'): WorkspaceSpec {
  return {
    id, name: `ws-${id}`, labels: [], workspaceRoot: `/root/${id}`, workspaceSubdir: '',
    kind, authMode: 'oauth', env: { plain: {}, secretKeys: [] }
  } as unknown as WorkspaceSpec;
}
function live(id: string, kind: 'container' | 'local', state: WorkspaceState): Workspace {
  return { ...spec(id, kind), state, containerId: `c-${id}`, status: 'Up' } as Workspace;
}
const privateDir = async (id: string): Promise<string> => `/fleet/${id}`;
const down = (): PromiseSettledResult<Workspace[]> => ({
  status: 'rejected',
  reason: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
});
const up = (ws: Workspace[]): PromiseSettledResult<Workspace[]> => ({ status: 'fulfilled', value: ws });

describe('isDaemonConnectError', () => {
  it('matches daemon-connect codes', () => {
    for (const code of ['ECONNREFUSED', 'ENOENT', 'ENOTFOUND', 'EPIPE', 'ECONNRESET']) {
      expect(isDaemonConnectError(Object.assign(new Error('x'), { code }))).toBe(true);
    }
  });
  it('rejects everything else', () => {
    expect(isDaemonConnectError(new Error('boom'))).toBe(false);
    expect(isDaemonConnectError(Object.assign(new Error('x'), { code: 'EAUTH' }))).toBe(false);
    expect(isDaemonConnectError(undefined)).toBe(false);
    expect(isDaemonConnectError({ code: 404 })).toBe(false);
  });
});

describe('mergeWorkspaces', () => {
  it('daemon up: merges live + manifests and repopulates lastKnown', async () => {
    const lastKnown = new Map<string, WorkspaceState>([['stale-id', 'running']]);
    const out = await mergeWorkspaces({
      dockerResult: up([live('a', 'container', 'running')]),
      localLive: [live('l', 'local', 'running')],
      manifests: [spec('a', 'container'), spec('b', 'container'), spec('l', 'local')],
      lastKnown, privateDir, factoryMirror: MIRROR
    });
    const byId = new Map(out.map((w) => [w.id, w]));
    expect(byId.get('a')?.state).toBe('running');
    expect(byId.get('a')?.workspaceRoot).toBe('/fleet/a'); // container root is canonical
    expect(byId.get('b')?.state).toBe('deleted');          // manifest with no live entry
    expect(byId.get('l')?.state).toBe('running');
    expect(byId.get('l')?.workspaceRoot).toBe('/root/l');  // local keeps manifest root
    // map repopulated from merged container states, stale ids dropped
    expect(lastKnown.get('a')).toBe('running');
    expect(lastKnown.get('b')).toBe('deleted');
    expect(lastKnown.has('stale-id')).toBe(false);
    expect(lastKnown.has('l')).toBe(false);                // container-kind only
  });

  it('daemon down: container manifests become unreachable with lastKnownState', async () => {
    const lastKnown = new Map<string, WorkspaceState>([['a', 'running'], ['p', 'paused']]);
    const out = await mergeWorkspaces({
      dockerResult: down(),
      localLive: [live('l', 'local', 'running')],
      manifests: [spec('a', 'container'), spec('p', 'container'), spec('l', 'local')],
      lastKnown, privateDir, factoryMirror: MIRROR
    });
    const byId = new Map(out.map((w) => [w.id, w]));
    expect(byId.get('a')).toMatchObject({ state: 'unreachable', lastKnownState: 'running' });
    expect(byId.get('a')?.containerId).toBeUndefined();
    expect(byId.get('p')).toMatchObject({ state: 'unreachable', lastKnownState: 'paused' });
    expect(byId.get('l')?.state).toBe('running');          // local unaffected
    expect(lastKnown.get('a')).toBe('running');            // map NOT clobbered while down
  });

  it('daemon down: deleted stays deleted; unknown ids get no lastKnownState', async () => {
    const lastKnown = new Map<string, WorkspaceState>([['gone', 'deleted']]);
    const out = await mergeWorkspaces({
      dockerResult: down(), localLive: [],
      manifests: [spec('gone', 'container'), spec('mystery', 'container')],
      lastKnown, privateDir, factoryMirror: MIRROR
    });
    const byId = new Map(out.map((w) => [w.id, w]));
    expect(byId.get('gone')?.state).toBe('deleted');
    expect(byId.get('gone')?.lastKnownState).toBeUndefined();
    expect(byId.get('mystery')).toMatchObject({ state: 'unreachable' });
    expect(byId.get('mystery')?.lastKnownState).toBeUndefined();
  });

  it('non-connect docker errors rethrow', async () => {
    const boom = new Error('label filter exploded');
    await expect(
      mergeWorkspaces({
        dockerResult: { status: 'rejected', reason: boom }, localLive: [],
        manifests: [], lastKnown: new Map(), privateDir, factoryMirror: MIRROR
      })
    ).rejects.toBe(boom);
  });

  it('recovery: an up-merge after a down-merge restores real states', async () => {
    const lastKnown = new Map<string, WorkspaceState>();
    const args = { localLive: [], manifests: [spec('a', 'container')], lastKnown, privateDir, factoryMirror: MIRROR };
    await mergeWorkspaces({ ...args, dockerResult: up([live('a', 'container', 'running')]) });
    const during = await mergeWorkspaces({ ...args, dockerResult: down() });
    expect(during[0]).toMatchObject({ state: 'unreachable', lastKnownState: 'running' });
    const after = await mergeWorkspaces({ ...args, dockerResult: up([live('a', 'container', 'paused')]) });
    expect(after[0].state).toBe('paused');
    expect(after[0].lastKnownState).toBeUndefined();
    expect(lastKnown.get('a')).toBe('paused');
  });

  it('manifest-only terminalRenderer overlay: live workspace inherits manifest override (#268)', async () => {
    const spec_a = { ...spec('a', 'container'), terminalRenderer: 'webgl' as const };
    const live_a = { ...live('a', 'container', 'running') }; // no terminalRenderer
    const out = await mergeWorkspaces({
      dockerResult: up([live_a]),
      localLive: [],
      manifests: [spec_a],
      lastKnown: new Map(),
      privateDir, factoryMirror: MIRROR
    });
    expect(out[0]).toMatchObject({ id: 'a', terminalRenderer: 'webgl' });
  });

  it('manifest-only publish overlay: a live workspace keeps its publish block', async () => {
    const publish = { to: ['01JC00000000000000000000R1'], since: { '01JC00000000000000000000R1': 5 } };
    const out = await mergeWorkspaces({
      dockerResult: up([live('a', 'container', 'running')]),
      localLive: [],
      manifests: [{ ...spec('a', 'container'), publish }],
      lastKnown: new Map(),
      privateDir, factoryMirror: MIRROR
    });
    expect(out[0].publish).toEqual(publish);
  });

  it('manifest-only githubAccess overlay: a live container keeps its GitHub access', async () => {
    const githubAccess = { rules: [{ pattern: 'o/a', public: true, private: true, level: 'write' as const, expiresAt: null }] };
    const out = await mergeWorkspaces({
      dockerResult: up([live('a', 'container', 'running')]),
      localLive: [],
      manifests: [{ ...spec('a', 'container'), githubAccess }],
      lastKnown: new Map(),
      privateDir, factoryMirror: MIRROR
    });
    expect(out[0].githubAccess).toEqual(githubAccess);
  });
});

describe('mergeWorkspaces: remote bookmarks', () => {
  const bookmark = { url: 'https://h', tier: 'read' as const, login: 'a', checkedAt: 1 };
  const remoteSpec = (id: string): WorkspaceSpec => ({ ...spec(id, 'container'), kind: 'remote', workspaceRoot: '', remote: bookmark }) as WorkspaceSpec;

  it('a remote row comes only from remoteLive, never from docker-down synthesis or lastKnown', async () => {
    const lastKnown = new Map<string, WorkspaceState>();
    const out = await mergeWorkspaces({
      dockerResult: down(),
      localLive: [],
      remoteLive: [{ ...remoteSpec('r1'), state: 'unreachable', containerId: 'r1' } as Workspace],
      manifests: [remoteSpec('r1'), remoteSpec('r2')],
      lastKnown,
      privateDir,
      factoryMirror: MIRROR
    });
    expect(out.map((w) => [w.id, w.state, w.workspaceRoot, w.remote?.url])).toEqual([['r1', 'unreachable', '', 'https://h']]);
    const up2 = await mergeWorkspaces({
      dockerResult: up([]),
      localLive: [],
      remoteLive: [{ ...remoteSpec('r1'), state: 'running', containerId: 'r1' } as Workspace],
      manifests: [remoteSpec('r1')],
      lastKnown,
      privateDir,
      factoryMirror: MIRROR
    });
    expect(up2[0].state).toBe('running');
    expect(lastKnown.has('r1')).toBe(false);
  });

  it('a non-remote live row never picks up a bookmark from a same-id manifest', async () => {
    const out = await mergeWorkspaces({
      dockerResult: up([live('r1', 'container', 'running')]),
      localLive: [],
      remoteLive: [],
      manifests: [remoteSpec('r1')],
      lastKnown: new Map(),
      privateDir,
      factoryMirror: MIRROR
    });
    expect(out[0]).toMatchObject({ kind: 'container', workspaceRoot: '/fleet/r1' });
    expect(out[0].remote).toBeUndefined();
  });
});
