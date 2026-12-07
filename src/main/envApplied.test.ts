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

const NEW = { A: 'new' };
const OLD_H = envHash({ A: 'old' });
const NEW_H = envHash(NEW);

it('isEnvPending: a container compares its recorded hash; no record is not pending', async () => {
  const deps = (applied: string | null) => ({
    kind: async () => 'container' as const,
    applied: async () => applied,
    localHashes: () => [],
    current: async () => NEW
  });
  expect(await isEnvPending('w', deps(OLD_H))).toBe(true);
  expect(await isEnvPending('w', deps(NEW_H))).toBe(false);
  expect(await isEnvPending('w', deps(null))).toBe(false);
});

it('isEnvPending: a local workspace is pending iff any live session was spawned with another env', async () => {
  const deps = (hashes: string[]) => ({
    kind: async () => 'local' as const,
    applied: async () => NEW_H,
    localHashes: () => hashes,
    current: async () => NEW
  });
  expect(await isEnvPending('w', deps([]))).toBe(false);
  expect(await isEnvPending('w', deps([NEW_H]))).toBe(false);
  expect(await isEnvPending('w', deps([NEW_H, OLD_H]))).toBe(true);
});

it('isEnvPending: never pending while the vault is degraded (an undecryptable vault resolves empty)', async () => {
  const d = {
    kind: async () => 'container' as const,
    applied: async () => OLD_H,
    localHashes: () => [OLD_H],
    current: async () => ({}),
    degraded: async () => true
  };
  expect(await isEnvPending('w', d)).toBe(false);
  expect(await isEnvPending('w', { ...d, kind: async () => 'local' as const })).toBe(false);
});

it('withEnvStale: flags stale running/paused/stopped containers and locals with a stale live session; never remote, deleted, unreachable or unrecorded', async () => {
  const applied: Record<string, string | null> = {
    c1: OLD_H, c2: OLD_H, c3: OLD_H, c4: NEW_H, c5: null, c6: OLD_H, c7: OLD_H, l1: NEW_H, l2: OLD_H, l3: OLD_H, r1: OLD_H
  };
  const live: Record<string, string[]> = { l1: [NEW_H, OLD_H], l3: [NEW_H] };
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
    { id: 'l3', kind: 'local' as const, state: 'running' as const },
    { id: 'r1', kind: 'remote' as const, state: 'running' as const }
  ];
  const deps = {
    applied: async (id: string) => applied[id] ?? null,
    localHashes: (id: string) => live[id] ?? [],
    current: async () => NEW
  };
  const out = await withEnvStale(list, deps);
  expect(Object.fromEntries(out.map((w) => [w.id, w.envStale]))).toEqual({
    c1: true, c2: true, c3: true, c4: false, c5: false, c6: false, c7: false, l1: true, l2: false, l3: false, r1: false
  });
  expect(list[0]).not.toHaveProperty('envStale');
  const degraded = await withEnvStale(list, { ...deps, degraded: async () => true });
  expect(degraded.every((w) => !w.envStale)).toBe(true);
});
