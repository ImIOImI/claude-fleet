import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

let root = '';
vi.mock('./paths.js', () => ({ workspaceStateDir: (id: string) => join(root, id) }));

const { recordEnvApplied, readEnvApplied, isEnvPending, envStaleIds } = await import('./envApplied.js');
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

it('envStaleIds: keeps only pending container workspaces, in order; a throwing check is not stale', async () => {
  const kinds: Record<string, 'container' | 'local' | 'remote' | null> = { a: 'container', b: 'local', c: 'container', d: 'container', e: 'remote' };
  const pending: Record<string, boolean> = { a: true, b: true, c: false, e: true };
  const ids = await envStaleIds(['a', 'b', 'c', 'd', 'e'], {
    kind: async (id) => kinds[id] ?? null,
    pending: async (id) => {
      if (id === 'd') throw new Error('boom');
      return pending[id] ?? false;
    }
  });
  expect(ids).toEqual(['a']);
});
