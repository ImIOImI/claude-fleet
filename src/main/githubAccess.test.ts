import { describe, expect, it, vi } from 'vitest';
import { createGithubAccess, mergeFormAccess, type GithubAccessManifest } from './githubAccess.js';
import type { GithubAccess, GithubRule } from '../preload/githubTokenTypes.js';

const rule = (pattern: string, o: Partial<GithubRule> = {}): GithubRule => ({ pattern, public: true, private: true, level: 'write', expiresAt: null, ...o });

function rig(initial: GithubAccessManifest[]) {
  const disk = new Map(initial.map((m) => [m.id, { ...m }]));
  const accessChanged = vi.fn();
  const onChanged = vi.fn();
  const svc = createGithubAccess({
    readManifest: async (id) => (disk.has(id) ? { ...disk.get(id)! } : null),
    writeManifest: async (m) => void disk.set(m.id, { ...m }),
    accessChanged,
    usage: () => ({ issuedLastHour: 2, lastUsedAt: 5, outstanding: 1 }),
    onChanged,
    now: () => 100
  });
  return { svc, disk, accessChanged, onChanged };
}

const ACCESS: GithubAccess = { rules: [rule('acme/api')] };

describe('createGithubAccess', () => {
  it('writes the access, reports the change and returns the rail view', async () => {
    const r = rig([{ id: 'c', kind: 'container' }]);
    await r.svc.setWorkspaceAccess('c', ACCESS);
    expect(r.disk.get('c')!.githubAccess).toEqual(ACCESS);
    expect(r.accessChanged).toHaveBeenCalledWith('c', ACCESS);
    expect(r.onChanged).toHaveBeenCalledWith('c');
    expect(await r.svc.workspaceAccess('c')).toEqual({ rules: ACCESS.rules, requests: 'ask', issuedLastHour: 2, lastUsedAt: 5, outstanding: 1 });
    await r.svc.setWorkspaceAccess('c', null);
    expect(r.disk.get('c')!.githubAccess).toBeUndefined();
    expect(r.accessChanged).toHaveBeenLastCalledWith('c', undefined);
    expect(await r.svc.workspaceAccess('c')).toEqual({ rules: [], requests: 'ask', issuedLastHour: 2, lastUsedAt: 5, outstanding: 1 });
  });

  it('keeps live temporary rows through a form save and drops forged or expired ones', async () => {
    const live = rule('t/live', { id: 'g1', expiresAt: 200, grantedAt: 1, login: 'octocat' });
    const r = rig([{ id: 'c', kind: 'container', githubAccess: { rules: [live, rule('t/old', { id: 'g0', expiresAt: 50 }), rule('acme/api')] } }]);
    await r.svc.setWorkspaceAccess('c', { rules: [rule('forged/*', { expiresAt: 9e15, id: 'x' }), rule('acme/*', { level: 'read', login: 'z' } as Partial<GithubRule>)], requests: 'deny' });
    expect(r.disk.get('c')!.githubAccess).toEqual({ rules: [live, rule('acme/*', { level: 'read' })], requests: 'deny' });
    expect((await r.svc.workspaceAccess('c'))!.rules).toEqual([live, rule('acme/*', { level: 'read' })]);
  });

  it('updateAccess rewrites under the lock and reports the change', async () => {
    const r = rig([{ id: 'c', kind: 'container', githubAccess: ACCESS }, { id: 'l', kind: 'local' }]);
    const out = await r.svc.updateAccess('c', (m) => ({ rules: [rule('new/x'), ...(m.githubAccess?.rules ?? [])] }));
    expect(out?.githubAccess?.rules.map((x) => x.pattern)).toEqual(['new/x', 'acme/api']);
    expect(r.accessChanged).toHaveBeenCalledWith('c', out?.githubAccess);
    await expect(r.svc.updateAccess('l', () => ACCESS)).resolves.toBeNull();
    await expect(r.svc.updateAccess('gone', () => ACCESS)).resolves.toBeNull();
  });

  it('refuses other kinds and unknown workspaces', async () => {
    const r = rig([{ id: 'l', kind: 'local' }]);
    await expect(r.svc.setWorkspaceAccess('l', ACCESS)).rejects.toThrow(/container/);
    await expect(r.svc.setWorkspaceAccess('x', ACCESS)).rejects.toThrow(/No such workspace/);
    expect(await r.svc.workspaceAccess('l')).toBeNull();
    expect(r.accessChanged).not.toHaveBeenCalled();
  });
});

describe('mergeFormAccess', () => {
  it('is undefined when no rule and the default policy are left', () => {
    expect(mergeFormAccess(undefined, null, 0)).toBeUndefined();
    expect(mergeFormAccess({ rules: [rule('t/x', { id: 'g', expiresAt: 5 })] }, null, 0)).toEqual({ rules: [rule('t/x', { id: 'g', expiresAt: 5 })] });
  });
});
