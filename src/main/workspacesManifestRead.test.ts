// An unreadable workspace.json (e.g. read mid-write) drops that workspace from
// listWorkspaceManifests for the call; it must be logged, while a missing
// manifest or a stray file in the state root stays silent.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let userDataDir = '';

vi.mock('electron', () => ({
  app: {
    getPath: (which: string) => {
      if (which === 'userData' || which === 'home') return userDataDir;
      throw new Error(`unexpected getPath: ${which}`);
    }
  }
}));
const logged: Array<{ type: string; level: string; workspaceId?: string }> = [];
vi.mock('./errorLog.js', () => ({ logError: (p: { type: string; level: string; workspaceId?: string }) => { logged.push(p); } }));

const { listWorkspaceManifests, readWorkspaceManifest, writeWorkspaceManifest, writeWorkspaceManifestAwsRoles } = await import('./workspaces.js');
const { stateRoot, workspaceManifestPath } = await import('./paths.js');

const spec = (id: string) => ({
  id, name: id, labels: [], workspaceRoot: '/w', workspaceSubdir: '', kind: 'container' as const, authMode: 'oauth' as const,
  env: { plain: {}, secretKeys: [] }, mirror: { default: 'on' as const, cleanup: 'delete' as const }, createdAt: 1, lastUsedAt: 1
});

async function writeRaw(id: string, body: object): Promise<void> {
  await mkdir(join(stateRoot(), id), { recursive: true });
  await writeFile(workspaceManifestPath(id), JSON.stringify(body), 'utf8');
}

beforeEach(async () => {
  userDataDir = await mkdtemp(join(tmpdir(), 'cf-manifest-read-'));
  logged.length = 0;
});
afterEach(async () => {
  await rm(userDataDir, { recursive: true, force: true });
});

it('logs a truncated manifest that drops its workspace from the list', async () => {
  await writeWorkspaceManifest(spec('A'));
  await writeWorkspaceManifest(spec('B'));
  await writeFile(workspaceManifestPath('B'), '{"id": "B", "na', 'utf8'); // mid-write
  expect((await listWorkspaceManifests()).map((s) => s.id)).toEqual(['A']);
  expect(logged).toEqual([expect.objectContaining({ type: 'manifest-unreadable', level: 'warn', workspaceId: 'B' })]);
});

it('stays quiet for a state dir without a manifest and a stray file in the state root', async () => {
  await writeWorkspaceManifest(spec('A'));
  await mkdir(join(stateRoot(), 'no-manifest'), { recursive: true });
  await writeFile(join(stateRoot(), 'stray.txt'), 'x', 'utf8');
  expect((await listWorkspaceManifests()).map((s) => s.id)).toEqual(['A']);
  expect(logged).toEqual([]);
});

it('keeps well-formed mounts on a container manifest', async () => {
  await writeRaw('C', { ...spec('C'), mounts: [
    { hostPath: '/data', containerPath: '/mnt/data', readOnly: true },
    { hostPath: 7 }
  ] });
  expect((await readWorkspaceManifest('C'))?.mounts).toEqual([
    { hostPath: '/data', containerPath: '/mnt/data', readOnly: true }
  ]);
});

it('drops mounts on a local manifest', async () => {
  await writeRaw('D', { ...spec('D'), kind: 'local', mounts: [
    { hostPath: '/data', containerPath: '/mnt/data', readOnly: false }
  ] });
  expect((await readWorkspaceManifest('D'))?.mounts).toBeUndefined();
});

it('keeps a sanitized publish block on a local manifest', async () => {
  const R = '01JC00000000000000000000R1';
  await writeRaw('E', { ...spec('E'), kind: 'local', publish: { to: [R, 'junk'], since: { [R]: 5 } } });
  expect((await readWorkspaceManifest('E'))?.publish).toEqual({ to: [R], since: { [R]: 5 } });
});

it('keeps awsRoles in order on a container manifest and drops them elsewhere', async () => {
  await writeRaw('E', { ...spec('E'), awsRoles: ['ro', 'plan', 'ro', 'bad name'] });
  expect((await readWorkspaceManifest('E'))?.awsRoles).toEqual(['ro', 'plan']);
  await writeRaw('F', { ...spec('F'), kind: 'local', awsRoles: ['ro'] });
  expect((await readWorkspaceManifest('F'))?.awsRoles).toBeUndefined();
});

it('a manifest write holding a stale read keeps the on-disk awsRoles', async () => {
  const stale = { ...spec('G'), awsRoles: ['prod-admin', 'ro'] };
  await writeWorkspaceManifestAwsRoles(stale);
  await writeWorkspaceManifestAwsRoles({ ...spec('G'), awsRoles: ['ro'] });
  await writeWorkspaceManifest({ ...stale, lastUsedAt: 2 });
  const m = await readWorkspaceManifest('G');
  expect(m?.awsRoles).toEqual(['ro']);
  expect(m?.lastUsedAt).toBe(2);
});

it('migrates githubAccess on a container manifest, drops it elsewhere and reads an invalid one as none', async () => {
  await writeRaw('H', { ...spec('H'), githubAccess: { repositories: ['Acme/Api', 'acme/api.git', 'acme/web'], level: 'write-prs' } });
  const r = (pattern: string) => ({ pattern, public: true, private: true, level: 'write-prs', expiresAt: null });
  expect((await readWorkspaceManifest('H'))?.githubAccess).toEqual({ rules: [r('acme/api'), r('acme/web')] });
  await writeRaw('I', { ...spec('I'), kind: 'local', githubAccess: { repositories: ['acme/api'], level: 'read' } });
  expect((await readWorkspaceManifest('I'))?.githubAccess).toBeUndefined();
  await writeRaw('J', { ...spec('J'), githubAccess: { repositories: ['a*/x'], level: 'read' } });
  expect((await readWorkspaceManifest('J'))?.githubAccess).toBeUndefined();
});

it('a manifest write holding a stale read keeps the on-disk githubAccess', async () => {
  const rule = (pattern: string) => ({ pattern, public: true, private: true, level: 'write' as const, expiresAt: null });
  const stale = { ...spec('K'), githubAccess: { rules: [rule('acme/api'), rule('acme/secret')] } };
  await writeWorkspaceManifestAwsRoles(stale);
  await writeWorkspaceManifestAwsRoles({ ...spec('K'), githubAccess: undefined });
  await writeWorkspaceManifest({ ...stale, lastUsedAt: 2 });
  const m = await readWorkspaceManifest('K');
  expect(m?.githubAccess).toBeUndefined();
  expect(m?.lastUsedAt).toBe(2);
});
