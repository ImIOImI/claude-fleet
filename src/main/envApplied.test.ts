import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let root = '';
vi.mock('./paths.js', () => ({ workspaceStateDir: (id: string) => join(root, id) }));

const { recordEnvApplied, readEnvApplied, isEnvPending, withEnvStale } = await import('./envApplied.js');
const { envHash } = await import('./vaultModel.js');

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'envapplied-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('round-trips a hash and never stores values', async () => {
  expect(await readEnvApplied('01HW1')).toBeNull();
  await recordEnvApplied('01HW1', { A: 'secret-value' });
  expect(await readEnvApplied('01HW1')).toBe(envHash({ A: 'secret-value' }));
  const raw = await (await import('node:fs/promises')).readFile(join(root, '01HW1', 'env-applied.json'), 'utf8');
  expect(raw).not.toContain('secret-value');
});

it('isEnvPending: a stopped local workspace is never pending; containers and live locals compare hashes', async () => {
  const deps = (kind: 'container' | 'local' | null, live: boolean, applied: string | null) => ({
    kind: async () => kind,
    localLive: async () => live,
    applied: async () => applied,
    current: async () => ({ A: 'new' })
  });
  const stale = envHash({ A: 'old' });
  expect(await isEnvPending('w', deps('local', false, stale))).toBe(false);
  expect(await isEnvPending('w', deps('local', true, stale))).toBe(true);
  expect(await isEnvPending('w', deps('container', false, stale))).toBe(true);
  expect(await isEnvPending('w', deps('container', false, envHash({ A: 'new' })))).toBe(false);
  expect(await isEnvPending('w', deps('container', false, null))).toBe(false);
});

it('withEnvStale: flags stale running/paused/stopped containers and live locals; never remote, deleted, unreachable or unrecorded', async () => {
  const old = envHash({ A: 'old' });
  const applied: Record<string, string | null> = {
    c1: old, c2: old, c3: old, c4: envHash({ A: 'new' }), c5: null, c6: old, c7: old, l1: old, l2: old, r1: old
  };
  const list = [
    { id: 'c1', kind: 'container' as const, state: 'running' as const },
    { id: 'c2', kind: 'container' as const, state: 'paused' as const },
    { id: 'c3', kind: 'container' as const, state: 'stopped' as const },
    { id: 'c4', kind: 'container' as const, state: 'running' as const },
    { id: 'c5', kind: 'container' as const, state: 'running' as const },
    { id: 'c6', kind: 'container' as const, state: 'deleted' as const },
    { id: 'c7', kind: 'container' as const, state: 'unreachable' as const },
    { id: 'l1', kind: 'local' as const, state: 'running' as const },
    { id: 'l2', kind: 'local' as const, state: 'stopped' as const },
    { id: 'r1', kind: 'remote' as const, state: 'running' as const }
  ];
  const out = await withEnvStale(list, { applied: async (id) => applied[id] ?? null, current: async () => ({ A: 'new' }) });
  expect(Object.fromEntries(out.map((w) => [w.id, w.envStale]))).toEqual({
    c1: true, c2: true, c3: true, c4: false, c5: false, c6: false, c7: false, l1: true, l2: false, r1: false
  });
  expect(list[0]).not.toHaveProperty('envStale');
});
