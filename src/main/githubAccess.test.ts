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
    globalLifetime: async () => ({ minutes: 20 }),
    now: () => 100
  });
  return { svc, disk, accessChanged, onChanged };
}

const ACCESS: GithubAccess = { rules: [rule('acme/api')] };

describe('workspace token lifetime', () => {
  it('stores the override, resolves it over the global setting, and clears it', async () => {
    const r = rig([{ id: 'c', kind: 'container' }, { id: 'l', kind: 'local' }]);
    expect(await r.svc.workspaceTokenLifetime('c')).toEqual({ global: { minutes: 20 }, workspace: {}, effective: { minutes: 20, agentMaxMinutes: 120 } });
    await r.svc.setWorkspaceTokenLifetime('c', { agentMaxMinutes: 240 });
    expect(r.disk.get('c')!.githubTokenLifetime).toEqual({ agentMaxMinutes: 240 });
    expect(r.onChanged).toHaveBeenCalledWith('c');
    expect(await r.svc.lifetime('c')).toEqual({ minutes: 20, agentMaxMinutes: 240 });
    await r.svc.setWorkspaceTokenLifetime('c', null);
    expect(r.disk.get('c')!.githubTokenLifetime).toBeUndefined();
    await r.svc.setWorkspaceTokenLifetime('c', {});
    expect(r.disk.get('c')!.githubTokenLifetime).toBeUndefined();
    await expect(r.svc.setWorkspaceTokenLifetime('l', { minutes: 5 })).rejects.toThrow(/container/);
    expect(await r.svc.workspaceTokenLifetime('l')).toBeNull();
    expect(await r.svc.lifetime('gone')).toEqual({ minutes: 20, agentMaxMinutes: 120 });
  });
});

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

describe('form save with the access it opened with', () => {
  it('keeps a Forever approval made while the form was open, and applies the form’s own changes', async () => {
    const opened: GithubAccess = { rules: [rule('acme/api'), rule('acme/old')] };
    const approved = rule('octo/x', { level: 'read' });
    const r = rig([{ id: 'c', kind: 'container', githubAccess: { rules: [approved, ...opened.rules] } }]);
    await r.svc.setWorkspaceAccess('c', { rules: [rule('acme/api', { level: 'read' }), rule('acme/new')] }, opened);
    expect(r.disk.get('c')!.githubAccess).toEqual({ rules: [approved, rule('acme/api', { level: 'read' }), rule('acme/new')] });
  });

  it('keeps a policy only the disk changed, takes one the form changed, and does not duplicate a rule both added', async () => {
    const r = rig([{ id: 'c', kind: 'container', githubAccess: { rules: [rule('octo/x'), rule('acme/api')], requests: 'deny' } }]);
    await r.svc.setWorkspaceAccess('c', { rules: [rule('octo/x'), rule('acme/api'), rule('acme/b')] }, { rules: [rule('acme/api')] });
    expect(r.disk.get('c')!.githubAccess).toEqual({ rules: [rule('octo/x'), rule('acme/api'), rule('acme/b')], requests: 'deny' });
    await r.svc.setWorkspaceAccess('c', { rules: [rule('acme/api')], requests: 'allow-read' }, { rules: [rule('octo/x'), rule('acme/api'), rule('acme/b')], requests: 'deny' });
    expect(r.disk.get('c')!.githubAccess).toEqual({ rules: [rule('acme/api')], requests: 'allow-read' });
  });

  it('clearing the form keeps rules approved since it opened', async () => {
    const approved = rule('octo/*', { private: false, level: 'read' });
    const r = rig([{ id: 'c', kind: 'container', githubAccess: { rules: [approved, rule('acme/api')] } }]);
    await r.svc.setWorkspaceAccess('c', null, { rules: [rule('acme/api')] });
    expect(r.disk.get('c')!.githubAccess).toEqual({ rules: [approved] });
  });

  it('refuses a merge past the rule cap', () => {
    const disk: GithubAccess = { rules: Array.from({ length: 60 }, (_, i) => rule(`d/r${i}`)) };
    const form: GithubAccess = { rules: Array.from({ length: 60 }, (_, i) => rule(`f/r${i}`)) };
    expect(() => mergeFormAccess(disk, form, 0, null)).toThrow(/At most 100/);
  });
});
