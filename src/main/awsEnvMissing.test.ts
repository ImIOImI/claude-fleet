import { describe, expect, it, vi } from 'vitest';
import { createAwsEnvProbe } from './awsEnvMissing.js';

const row = (over: Record<string, unknown> = {}) => ({
  id: 'w1',
  kind: 'container' as const,
  state: 'running' as const,
  containerId: 'c1',
  awsRoles: ['tf-plan-dev'],
  ...over
});

describe('createAwsEnvProbe', () => {
  it('flags a container with roles and no AWS_CONFIG_FILE', async () => {
    const probe = createAwsEnvProbe(async () => false);
    expect((await probe([row()]))[0].awsEnvMissing).toBe(true);
  });

  it('is false with the var, without roles, for other kinds and for deleted rows', async () => {
    const hasEnv = vi.fn(async (c: string) => c === 'c1');
    const probe = createAwsEnvProbe(hasEnv);
    const out = await probe([
      row(),
      row({ id: 'w2', containerId: 'c2', awsRoles: undefined }),
      row({ id: 'w3', containerId: 'c3', awsRoles: [] }),
      row({ id: 'w4', containerId: 'c4', kind: 'local' }),
      row({ id: 'w5', containerId: undefined, state: 'deleted' })
    ]);
    expect(out.map((w) => w.awsEnvMissing)).toEqual([false, false, false, false, false]);
    expect(hasEnv).toHaveBeenCalledTimes(1);
  });

  it('inspects a container once, and again after it is replaced', async () => {
    const hasEnv = vi.fn(async () => false);
    const probe = createAwsEnvProbe(hasEnv);
    await probe([row()]);
    await probe([row()]);
    expect(hasEnv).toHaveBeenCalledTimes(1);
    await probe([row({ containerId: 'c9' })]);
    expect(hasEnv).toHaveBeenCalledTimes(2);
  });

  it('does not nag or cache when the inspect fails', async () => {
    const hasEnv = vi.fn(async () => null);
    const probe = createAwsEnvProbe(hasEnv);
    expect((await probe([row()]))[0].awsEnvMissing).toBe(false);
    await probe([row()]);
    expect(hasEnv).toHaveBeenCalledTimes(2);
  });
});
