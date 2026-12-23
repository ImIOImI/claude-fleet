import { describe, expect, it, vi } from 'vitest';
import { createGithubAccess, type GithubAccessManifest } from './githubAccess.js';

function rig(initial: GithubAccessManifest[]) {
  const disk = new Map(initial.map((m) => [m.id, { ...m }]));
  const accessChanged = vi.fn();
  const onChanged = vi.fn();
  const svc = createGithubAccess({
    readManifest: async (id) => (disk.has(id) ? { ...disk.get(id)! } : null),
    writeManifest: async (m) => void disk.set(m.id, { ...m }),
    accessChanged,
    usage: () => ({ issuedLastHour: 2, lastUsedAt: 5, outstanding: 1 }),
    onChanged
  });
  return { svc, disk, accessChanged, onChanged };
}

const ACCESS = { repositories: ['acme/api'], level: 'write' as const };

describe('createGithubAccess', () => {
  it('writes the access, reports the change and returns the rail view', async () => {
    const r = rig([{ id: 'c', kind: 'container' }]);
    await r.svc.setWorkspaceAccess('c', ACCESS);
    expect(r.disk.get('c')!.githubAccess).toEqual(ACCESS);
    expect(r.accessChanged).toHaveBeenCalledWith('c', ACCESS, undefined);
    expect(r.onChanged).toHaveBeenCalledWith('c');
    expect(await r.svc.workspaceAccess('c')).toEqual({ ...ACCESS, issuedLastHour: 2, lastUsedAt: 5, outstanding: 1 });
    await r.svc.setWorkspaceAccess('c', null);
    expect(r.disk.get('c')!.githubAccess).toBeUndefined();
    expect(r.accessChanged).toHaveBeenLastCalledWith('c', undefined, ACCESS);
    expect(await r.svc.workspaceAccess('c')).toBeNull();
  });

  it('refuses other kinds and unknown workspaces', async () => {
    const r = rig([{ id: 'l', kind: 'local' }]);
    await expect(r.svc.setWorkspaceAccess('l', ACCESS)).rejects.toThrow(/container/);
    await expect(r.svc.setWorkspaceAccess('x', ACCESS)).rejects.toThrow(/No such workspace/);
    expect(await r.svc.workspaceAccess('l')).toBeNull();
    expect(r.accessChanged).not.toHaveBeenCalled();
  });
});
