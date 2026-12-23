import { describe, expect, it, vi } from 'vitest';
import { createGithubEnvProbe } from './githubEnvMissing.js';

const ACCESS = { repositories: ['acme/api'], level: 'write' as const };
const row = (over: Record<string, unknown> = {}) => ({
  id: 'w1',
  kind: 'container' as const,
  state: 'running' as const,
  containerId: 'c1',
  githubAccess: ACCESS as typeof ACCESS | undefined,
  ...over
});

describe('createGithubEnvProbe', () => {
  it('flags access without the wiring, and wiring without access', async () => {
    const probe = createGithubEnvProbe(async (c) => c === 'c2');
    const out = await probe([row(), row({ id: 'w2', containerId: 'c2', githubAccess: undefined })]);
    expect(out.map((w) => w.githubEnvMissing)).toEqual([true, true]);
  });

  it('is false when they match, for other kinds and deleted rows', async () => {
    const hasEnv = vi.fn(async (c: string, key: string) => key === 'CLAUDE_FLEET_GH_CRED' && c === 'c1');
    const probe = createGithubEnvProbe(hasEnv);
    const out = await probe([
      row(),
      row({ id: 'w2', containerId: 'c2', githubAccess: undefined }),
      row({ id: 'w3', containerId: 'c3', kind: 'local' }),
      row({ id: 'w4', containerId: undefined, state: 'deleted' })
    ]);
    expect(out.map((w) => w.githubEnvMissing)).toEqual([false, false, false, false]);
    expect(hasEnv).toHaveBeenCalledTimes(2);
  });

  it('inspects a container once and does not nag or cache when the inspect fails', async () => {
    const hasEnv = vi.fn(async () => false);
    const probe = createGithubEnvProbe(hasEnv);
    await probe([row()]);
    await probe([row()]);
    expect(hasEnv).toHaveBeenCalledTimes(1);
    const failing = vi.fn(async () => null);
    const p2 = createGithubEnvProbe(failing);
    expect((await p2([row()]))[0].githubEnvMissing).toBe(false);
    await p2([row()]);
    expect(failing).toHaveBeenCalledTimes(2);
  });
});
